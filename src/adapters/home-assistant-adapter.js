export class HomeAssistantAdapter {
  #config;
  #resolveToken;
  #mapping;
  #fetch;
  #websocketFactory;
  #retire;
  #messageId = 0;
  #onStatus;
  #requestTimeoutMs;
  #websocketTimeoutMs;

  constructor({ config, mapping, resolveToken, fetchImpl = globalThis.fetch, websocketFactory = (url) => new WebSocket(url), onStatus = () => {}, requestTimeoutMs = 10_000, websocketTimeoutMs = 10_000 }) {
    if (!config?.baseUrl || !config?.tokenRef || !config?.siteRef || !config?.sourceRef) throw new Error("Home Assistant adapter requires baseUrl, tokenRef, siteRef, and sourceRef");
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1) throw new Error("Home Assistant request timeout must be a positive integer");
    if (!Number.isInteger(websocketTimeoutMs) || websocketTimeoutMs < 1) throw new Error("Home Assistant WebSocket timeout must be a positive integer");
    this.#config = { ...config, baseUrl: config.baseUrl.replace(/\/$/, "") };
    this.#resolveToken = resolveToken;
    this.#mapping = mapping;
    this.#fetch = fetchImpl;
    this.#websocketFactory = websocketFactory;
    this.#onStatus = onStatus;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#websocketTimeoutMs = websocketTimeoutMs;
  }

  get configuration() {
    return { siteRef: this.#config.siteRef, sourceRef: this.#config.sourceRef, baseUrl: this.#config.baseUrl, tokenRef: this.#config.tokenRef };
  }

  async getState(entityId, { signal } = {}) {
    const response = await this.#request(`/api/states/${encodeURIComponent(entityId)}`, { signal });
    if (!response.ok) throw new Error(`Home Assistant state request failed: ${response.status}`);
    const state = await response.json();
    return this.#normalizeState(state);
  }

  async callService(domain, service, serviceData, { signal } = {}) {
    const response = await this.#request(`/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`, { method: "POST", body: JSON.stringify(serviceData), signal });
    if (!response.ok) throw new Error(`Home Assistant service request failed: ${response.status}`);
    return { status: "acknowledged", response: await response.json() };
  }

  subscribeStateChanges(onObservation) {
    this.#retire?.();
    return new Promise((resolve, reject) => {
      let socket, timer, subscription, version = null;
      let subscribed = false;
      const current = () => this.#retire === retire;
      // The promise settles once. A later disconnect still terminates the stream
      // and reports exactly one failure to the site owner.
      const retire = (error = new Error(socket ? "Home Assistant WebSocket closed by adapter" :
        "Home Assistant WebSocket subscription was closed before connection"), reason, status = "degraded") => {
        if (!current()) return;
        this.#retire = undefined;
        clearTimeout(timer);
        if (socket) {
          socket.onmessage = socket.onerror = socket.onclose = null;
          try { socket.close(); } catch { /* Already detached. */ }
        }
        if (!subscribed) reject(error);
        if (reason) this.#onStatus({ status, reason });
      };
      this.#retire = retire;
      this.#onStatus({ status: "connecting", reason: "websocket_connecting" });
      timer = setTimeout(() => retire(
        new Error("Home Assistant WebSocket handshake timed out"),
        subscription === undefined ? "websocket_authentication_timeout" : "websocket_subscription_timeout"
      ), this.#websocketTimeoutMs);
      const failed = () => retire(new Error("Home Assistant WebSocket connection failed"), "websocket_connection_failed");
      const invalid = () => retire(new Error("Home Assistant WebSocket sent an invalid message"), "websocket_invalid_message");
      const connect = token => {
        if (!current()) return;
        if (!token) return failed();
        socket = this.#websocketFactory(`${this.#config.baseUrl.replace(/^http/, "ws")}/api/websocket`);
        socket.onclose = () => retire(new Error("Home Assistant WebSocket closed before authentication or subscription"),
          "websocket_closed", "offline");
        socket.onerror = failed;
        socket.onmessage = async ({ data }) => {
          if (!current()) return;
          let message;
          try { message = JSON.parse(data); } catch { return invalid(); }
          if (!message || typeof message.type !== "string") return invalid();
          try {
            switch (message.type) {
              case "auth_required":
                if (subscription !== undefined) return invalid();
                socket.send(JSON.stringify({ type: "auth", access_token: token }));
                break;
              case "auth_invalid":
                return retire(new Error("Home Assistant WebSocket authentication failed"), "websocket_authentication_failed");
              case "auth_ok":
                if (subscription !== undefined) return invalid();
                subscription = ++this.#messageId;
                version = message.ha_version ?? null;
                this.#onStatus({ status: "connecting", reason: "websocket_subscribing" });
                socket.send(JSON.stringify({ id: subscription, type: "subscribe_events", event_type: "state_changed" }));
                break;
              case "result":
                if (subscription === undefined || message.id !== subscription || subscribed) return;
                if (message.success !== true) return retire(new Error("Home Assistant WebSocket event subscription failed"),
                  "websocket_subscription_failed");
                subscribed = true;
                clearTimeout(timer);
                resolve({ status: "online", haVersion: version });
                this.#onStatus({ status: "online", reason: "websocket_subscribed", haVersion: version });
                break;
              case "event": {
                if (!subscribed || message.id !== subscription || message.event?.event_type !== "state_changed") return;
                const observation = this.#normalizeState(message.event.data?.new_state);
                if (observation) await onObservation(observation);
                break;
              }
            }
          } catch { failed(); }
        };
      };
      try { Promise.resolve(this.#resolveToken(this.#config.tokenRef)).then(connect).catch(failed); }
      catch { failed(); }
    });
  }

  close() {
    this.#retire?.(undefined, "adapter_closed", "offline");
  }

  async #request(path, options = {}) {
    options.signal?.throwIfAborted();
    const token = await this.#resolveToken(this.#config.tokenRef);
    options.signal?.throwIfAborted();
    if (!token) throw new Error("Home Assistant token reference could not be resolved");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    try {
      return await this.#fetch(`${this.#config.baseUrl}${path}`, { ...options, signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(options.headers ?? {}) } });
    } finally {
      clearTimeout(timer);
    }
  }

  #normalizeState(state) {
    if (!state?.entity_id || !state.last_updated) return null;
    const mapping = this.#mapping?.(state.entity_id);
    if (this.#mapping && !mapping) return null;
    return {
      siteRef: this.#config.siteRef, sourceRef: this.#config.sourceRef, externalEntityId: state.entity_id,
      property: mapping?.property ?? "state", freshnessMs: mapping?.freshnessMs ?? null,
      value: state.state, eventTime: state.last_updated, quality: "reported", rawAttributes: state.attributes ?? {}
    };
  }
}
