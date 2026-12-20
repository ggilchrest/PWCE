# Local recording host integration

Use the PWCE entry in `recording-studio.mjs` to prepare the Studio, recording policies and incident custody with an explicit state store and local service. The optional recorder connector receives the PWCE policy source and returns a stopped host with `start`, `retain`, `status` and `close` methods. The deployment is responsible for physical resource bindings and leases. Studio calls the host’s `close()` even during startup. The host must retire pending activation when close begins and settle only after draining it. Studio keeps its incident writer until startup and teardown settle.

Preparation rejects unreadable or quarantined state before calling the connector. `start({port})` binds Studio to loopback before starting the host. `close()` drains the listener and host. Supply environment values explicitly. Keep captures and all deployment state outside Git.

The selection helper in `incident-frame-selection.mjs` selects a still or a continuous run from measured, lease-validated frames. The device adapter remains responsible for frame acquisition, stopped-state checks and encoder shutdown. The recorder returns explicit coverage timestamps, including for partial evidence.

Use `synthetic-incident-review.mjs` for a disposable review and supply a synthetic clip generator. The fixture only opens its own marked custody and can run with capture disabled.
