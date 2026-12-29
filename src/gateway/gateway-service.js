import { readState, writeState } from '../runtime/storage-operations.js';
import {validateApprovalRecoveryRequest} from './approval-recovery-validation.js';
import {admissionEvidence} from '../actions/admission-evidence.js';
import {validateAdmissionRecoveryRequest} from './admission-recovery-validation.js';
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { assertRef } from "../domain/identity.js";
import { explainCurrent, queryAsOf, queryHistory } from "../domain/query-service.js";
import { qualifyProjection } from "../domain/observation-service.js";
import { getHealth } from "../runtime/health.js";
import { actionFingerprint } from "../actions/approval-service.js";
import { invocationEvidence } from "../actions/invocation-evidence.js";
import { incidentAccessRecord } from '../incidents/access-audit.js';

const PROFILE_ID = "pwce-agent-gateway.v1";
const PROFILE_VERSION = "1.0.0";
function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

const operationCatalog = deepFreeze([
  { operation: "context.getPreparedInputs", kind: "query", availability: "active" },
  { operation: "context.query", kind: "query", availability: "active" },
  { operation: "evidence.get", kind: "query", availability: "active" },
  { operation: "events.subscribe", kind: "stream", availability: "development" },
  { operation: "authority.evaluate", kind: "authority", availability: "active" },
  { operation: "authority.authorizeDispatch", kind: "authority", availability: "trusted_dispatch_only" },
  { operation: "authority.getGrants", kind: "authority", availability: "active" },
  { operation: "capabilities.getSnapshot", kind: "query", availability: "active" },
  { operation: "capabilities.invoke", kind: "effect", availability: "action_service_required" },
  { operation: "capabilities.getInvocation", kind: "query", availability: "action_service_required" },
  { operation: "trace.publish", kind: "trace", availability: "development" },
  { operation: "health.get", kind: "query", availability: "active" }
]);
const catalogDigest = createHash("sha256").update(JSON.stringify(operationCatalog)).digest("hex");
const executionModes = new Set(["normal", "live", "test", "replay", "simulation", "dry-run"]);

function digest(value) {
  return createHash("sha256").update(value).digest();
}

function equalDigest(left, right) {
  return left.length === right.length && timingSafeEqual(left, right);
}

function materialSourceRevision(state) {
  if (state.materialSourceRevision) return state.materialSourceRevision;
  return createHash("sha256").update(JSON.stringify({ sites: state.sites, sources: state.sources, entities: state.entities, observations: state.observations, projections: state.projections })).digest("hex");
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requestIdentity(value, label) {
  if (value === undefined) return randomUUID();
  if (typeof value !== "string" || value.length < 1 || value.length > 128) throw fail("invalid_request", `${label} must be a bounded string`);
  return value;
}

function optionalIdentity(value, label) {
  return value === undefined || value === null ? null : requestIdentity(value, label);
}

function identityList(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 32) throw fail("invalid_request", "participantRefs must be a bounded list");
  return [...new Set(value.map((item) => requestIdentity(item, "participantRef")))];
}

function sameIdentityList(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export class GatewayService {
  #store;
  #actionService;
  #clock;
  #principals = new Map();
  #contexts = new Map();
  #events = [];
  #eventSequence = 0;
  #eventListeners = new Set();
  #eventRetention;
  #unsubscribe = null;
  #eventReady;
  #eventPersistenceQueue = Promise.resolve();
  #eventFailure = null;
  #worldRef;
  #capabilitySnapshots = new Map();
  #snapshotRetention;
  #invalidatedSnapshots = new Set();
  #snapshotSourceDigest = null;

  constructor({ store, actionService = null, clock = () => new Date(), eventRetention = 500, snapshotRetention = 256 }) {
    this.#store = store;
    this.#actionService = actionService;
    this.#actionService?.setGrantChangeListener?.((change) => this.#onGrantChanged(change));
    if (!Number.isInteger(eventRetention) || eventRetention < 1 || eventRetention > 10_000) throw fail("invalid_request", "event retention outside allowed range");
    this.#eventRetention = eventRetention;
    if (!Number.isInteger(snapshotRetention) || snapshotRetention < 1 || snapshotRetention > 1024) throw fail('invalid_request', 'snapshot retention outside allowed range');
    this.#snapshotRetention = snapshotRetention;
    this.#clock = clock;
    this.#eventReady = this.#restoreEvents();
    this.#unsubscribe = store.subscribeCommits
      ? store.subscribeCommits(commit => {
        if (this.#worldRef !== undefined && this.#worldRef !== commit.worldRef) for (const reference of this.#capabilitySnapshots.keys()) this.#invalidatedSnapshots.add(reference);
        this.#worldRef = commit.worldRef;
        for (const listener of this.#eventListeners) listener.check();
        for (const event of commit.events) this.#acceptEvent(event);
      }, { clock })
      : store.subscribe?.((state, result, previousState) => {
        const prior = this.#eventPersistenceQueue;
        this.#observeState(state, result, previousState);
        return prior === this.#eventPersistenceQueue ? undefined : this.#eventPersistenceQueue;
      }) ?? null;
  }

  registerPrincipal({ principalRef, token, siteRefs = [] }) {
    assertRef(principalRef, "principalRef");
    if (typeof token !== "string" || token.length < 16) throw new Error("token must be a bounded secret");
    if (!Array.isArray(siteRefs) || siteRefs.some((siteRef) => { try { assertRef(siteRef, "siteRef"); return false; } catch { return true; } })) throw new Error("siteRefs must be scoped references");
    const revision = (this.#principals.get(principalRef)?.revision ?? 0) + 1;
    this.#principals.set(principalRef, { principalRef, tokenDigest: digest(token), siteRefs: new Set(siteRefs), revision });
    for (const context of this.#contexts.values()) if (context.principalRef === principalRef) this.#publishEvent({ type: "authority.invalidated", principalRef, siteRef: null, affectedRef: principalRef, reason: "principal_revision_changed", sourceRevision: revision });
    return { principalRef, siteRefs: [...siteRefs] };
  }

  issueAuthorityContext({ principalRef, token, siteRefs, ttlMs = 300_000, assistantRef, endpointRef, participantRefs, audienceRef }) {
    const principal = this.#principals.get(principalRef);
    if (typeof token !== "string" || !principal || !equalDigest(principal.tokenDigest, digest(token))) throw fail("authentication_failed", "authentication failed");
    if (!Array.isArray(siteRefs) || siteRefs.length === 0 || siteRefs.some((siteRef) => !principal.siteRefs.has(siteRef))) throw fail("authority_scope_denied", "requested authority exceeds principal scope");
    if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 3_600_000) throw fail("invalid_request", "ttlMs outside allowed range");
    const context = { authorityContextRef: randomUUID(), principalRef, principalRevision: principal.revision, grantRevision: this.#actionService?.getGrant(principalRef).revision ?? null, siteRefs: [...new Set(siteRefs)], assistantRef: optionalIdentity(assistantRef, "assistantRef"), endpointRef: optionalIdentity(endpointRef, "endpointRef"), participantRefs: identityList(participantRefs), audienceRef: optionalIdentity(audienceRef, "audienceRef"), expiresAt: new Date(this.#clock().valueOf() + ttlMs).toISOString() };
    this.#contexts.set(context.authorityContextRef, context);
    return { authorityContextRef: context.authorityContextRef, expiresAt: context.expiresAt, siteRefs: context.siteRefs };
  }

  authenticateAuthorityContext({ token, authorityContextRef }) {
    const context = this.#contexts.get(authorityContextRef);
    const principal = context ? this.#principals.get(context.principalRef) : null;
    if (typeof token !== "string" || !context || !principal || !equalDigest(principal.tokenDigest, digest(token))) throw fail("authentication_failed", "authentication failed");
    if (new Date(context.expiresAt) <= this.#clock()) throw fail("authority_context_expired", "authority context expired or unknown");
    if (context.principalRevision !== principal.revision) throw fail("authority_context_invalidated", "authority context invalidated");
    if (context.grantRevision !== (this.#actionService?.getGrant(context.principalRef).revision ?? null)) throw fail("authority_context_invalidated", "authority context invalidated");
    return { ...context, siteRefs: [...context.siteRefs], participantRefs: [...context.participantRefs] };
  }

  async requestAuthenticated({ token, ...request }) {
    this.authenticateAuthorityContext({ token, authorityContextRef: request.authorityContextRef });
    return this.request(request);
  }

  async recoverApprovalAuthenticated({token,...input}) {
    const request=validateApprovalRecoveryRequest(input);this.authenticateAuthorityContext({token,authorityContextRef:request.authorityContextRef});
    const remaining=Date.parse(request.deadline)-this.#clock().valueOf();if(!Number.isFinite(remaining)||remaining<=0||remaining>30000)throw fail('deadline_exceeded','approval recovery requires a current bounded read deadline');
    return this.#request(request,false,false,true);
  }

  async recoverAdmissionAuthenticated({token,...input}) {
    const request = validateAdmissionRecoveryRequest(input);
    this.authenticateAuthorityContext({token,authorityContextRef:request.authorityContextRef});
    const remaining = Date.parse(request.deadline) - this.#clock().valueOf();
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 30000) throw fail('deadline_exceeded', 'admission recovery requires a current bounded read deadline');
    return this.#request(request, false, true);
  }

  async request(request) {
    return this.#request(request);
  }

  /** Host-only entry point. Never route request JSON to this method. Possession
   * of an Agent bearer token does not confer trusted-dispatch transport access.
   * Both phases still authenticate and recheck the original scoped context. */
  async requestTrustedDispatch({ token, ...request }) {
    if (!["authority.authorizeDispatch", "capabilities.invoke"].includes(request.operation)) throw fail("unsupported_operation", "trusted dispatch supports admission and original invocation only");
    this.authenticateAuthorityContext({ token, authorityContextRef: request.authorityContextRef });
    return this.#request(request, true);
  }

  async #request({ profileId = PROFILE_ID, profileVersion = PROFILE_VERSION, operation, authorityContextRef, requestId, correlationId, worldRef, executionEnvironmentRef = "normal", deadline, assistantRef, endpointRef, participantRefs, audienceRef, ...input }, trustedDispatch = false, admissionRecovery = false, approvalRecovery = false) {
    input = structuredClone(input);
    participantRefs = structuredClone(participantRefs);
    await this.#eventReady;
    await this.#eventPersistenceQueue;
    if (this.#eventFailure) throw fail('event_persistence_unavailable', 'durable invalidation persistence failed');
    if (profileId !== PROFILE_ID || profileVersion !== PROFILE_VERSION) throw fail("incompatible_gateway_profile", "incompatible gateway profile");
    const state = await readState(this.#store, ['worldRef']);
    const requestContext = { requestId: requestIdentity(requestId, "requestId"), correlationId: requestIdentity(correlationId, "correlationId"), worldRef: worldRef ?? state.worldRef, executionEnvironmentRef };
    if (typeof requestContext.worldRef !== "string" || requestContext.worldRef.length < 1 || requestContext.worldRef.length > 128) throw fail("invalid_request", "worldRef must be a bounded string");
    if (requestContext.worldRef !== state.worldRef) throw fail("scope_denied", "world is outside the gateway boundary");
    if (!executionModes.has(executionEnvironmentRef)) throw fail("invalid_request", "executionEnvironmentRef is unsupported");
    if (deadline !== undefined && (typeof deadline !== "string" || Number.isNaN(new Date(deadline).valueOf()))) throw fail("invalid_request", "deadline must be a valid timestamp");
    if (deadline !== undefined && new Date(deadline) <= this.#clock()) throw fail("deadline_exceeded", "gateway request deadline has expired");
    const context = this.#contexts.get(authorityContextRef);
    if (!context || new Date(context.expiresAt) <= this.#clock()) throw fail("authority_context_expired", "authority context expired or unknown");
    if (optionalIdentity(assistantRef, "assistantRef") !== context.assistantRef || optionalIdentity(endpointRef, "endpointRef") !== context.endpointRef || optionalIdentity(audienceRef, "audienceRef") !== context.audienceRef || !sameIdentityList(identityList(participantRefs), context.participantRefs)) throw fail("scope_denied", "request identity is outside authority context");
    const principal = context ? this.#principals.get(context.principalRef) : null;
    if (!principal || context.principalRevision !== principal.revision) throw fail("authority_context_invalidated", "authority context invalidated");
    if (context.grantRevision !== (this.#actionService?.getGrant(context.principalRef).revision ?? null)) throw fail("authority_context_invalidated", "authority context invalidated");
    if (input.siteRef && !context.siteRefs.includes(input.siteRef)) throw fail("scope_denied", "site is outside authority context");
    const assertCurrent = () => {
      const current = this.#principals.get(context.principalRef);
      if (!current || current.revision !== context.principalRevision || context.grantRevision !== (this.#actionService?.getGrant(context.principalRef).revision ?? null)) throw fail("authority_context_invalidated", "authority context invalidated");
      if (new Date(context.expiresAt) <= this.#clock()) throw fail("authority_context_expired", "authority context expired");
      if (this.#worldRef !== requestContext.worldRef) throw fail("scope_denied", "World changed during request");
      if (deadline !== undefined && new Date(deadline) <= this.#clock()) throw fail("deadline_exceeded", "gateway request deadline has expired");
    };
    const metadata = { profileId: PROFILE_ID, profileVersion: PROFILE_VERSION, ...requestContext };
    const disclose = async value => {
      await this.#eventPersistenceQueue;
      if (this.#eventFailure) throw fail('event_persistence_unavailable', 'durable invalidation persistence failed');
      assertCurrent(); return value;
    };
    await this.#audit("gateway.request", { principalRef: context.principalRef, operation, siteRef: input.siteRef ?? null, ...requestContext });
    assertCurrent();
    if(operation==='authority.recoverApproval'){
      if(!approvalRecovery)throw fail('unsupported_operation','approval recovery requires its separately negotiated transport');
      const evidence=await this.#actionService?.readGatewayApprovalEvidence({principalRef:context.principalRef,requestKey:input.idempotencyKey,requestFingerprint:input.requestFingerprint,originalSnapshotRef:input.originalSnapshotRef,assertCurrent});assertCurrent();
      const scope=evidence?.review?.request?.gatewayScope;
      const matched=evidence&&JSON.parse(evidence.snapshot.snapshotJson).scope[0]===context.authorityContextRef&&context.siteRefs.includes(evidence.siteRef)&&evidence.review.request.executionEnvironmentRef===requestContext.executionEnvironmentRef&&scope?.worldRef===requestContext.worldRef&&scope.assistantRef===context.assistantRef&&scope.endpointRef===context.endpointRef&&scope.audienceRef===context.audienceRef&&sameIdentityList(scope.participantRefs,context.participantRefs);
      return {...metadata,approvalProfileId:'pwce-approval-recovery.v1',approvalProfileVersion:'1.0.0',status:matched?'known':'unknown',reason:matched?null:'approval_not_found',approvalEvidence:matched?evidence:null};
    }
    if (operation === 'authority.recoverAdmission') {
      if (!admissionRecovery) throw fail('unsupported_operation', 'admission recovery requires its separately negotiated transport');
      const result = await this.#recoverAdmission(context, {...input,...requestContext}, assertCurrent);
      assertCurrent();
      return {...metadata,recoveryProfileId:'pwce-admission-recovery.v1',recoveryProfileVersion:'1.0.0',...result};
    }
    if (operation === "health.get") return disclose({ ...metadata, ...(await getHealth(this.#store, { now: this.#clock, siteRefs: input.siteRef ? [input.siteRef] : context.siteRefs })) });
    if (operation === "context.getPreparedInputs") return disclose(this.#boundedPreparedResponse(input, { ...metadata, ...(await this.#preparedInputs(context, input)) }));
    if (operation === "context.query") return disclose(this.#boundedQueryResponse(input, { ...metadata, ...(await this.#query(context, input)) }));
    if (operation === "evidence.get") return disclose({ ...metadata, ...(await this.#evidence(context, input)) });
    if (operation === "authority.getGrants") {
      const result = await this.#grants(context);
      assertCurrent();
      return { ...metadata, ...result };
    }
    if (operation === "authority.evaluate") return disclose({ ...metadata, ...(await this.#evaluate(context, { ...input, ...requestContext })) });
    if (operation === "events.subscribe") return disclose({ ...metadata, ...(await this.#subscribeEvents(context, input)) });
    if (operation === "trace.publish") return disclose({ ...metadata, ...(await this.#publishTrace(context, { ...input, ...requestContext })) });
    if (operation === "authority.authorizeDispatch") {
      if (!trustedDispatch) throw fail("trusted_dispatch_only", "authority.authorizeDispatch is restricted to the trusted dispatch path");
      return { ...metadata, ...(await this.#invokeCapability(context, { ...input, ...requestContext, deadline }, assertCurrent, 'admit')) };
    }
    if (operation === "capabilities.getSnapshot") return disclose({ ...metadata, ...this.#capabilitySnapshot(context, requestContext, input.snapshotRef).value });
    if (operation === "capabilities.invoke") return { ...metadata, ...(await this.#invokeCapability(context, { ...input, ...requestContext, deadline }, assertCurrent, trustedDispatch ? 'dispatch' : 'combined')) };
    if (operation === "capabilities.getInvocation") return { ...metadata, ...(await this.#getInvocation(context, { ...input, ...requestContext, deadline }, assertCurrent)) };
    throw fail("unsupported_operation", `unsupported gateway operation: ${operation}`);
  }

  async #query(context, input) {
    const { mode, siteRef, externalEntityId, property } = input;
    const detail = input.detail === undefined ? "standard" : input.detail;
    const invalid = message => { throw fail("invalid_request", message); };
    for (const [key, modes] of [
      ["from", ["history"]], ["to", ["history"]], ["asOf", ["asOf"]], ["text", ["search"]],
      ["cursor", ["asOf", "history"]], ["allowStale", ["current", "explain"]], ["maxAgeMs", ["current", "explain"]]
    ]) {
      if (input[key] !== undefined && !modes.includes(mode)) invalid("context.query field does not apply to this mode");
    }
    if (input.text !== undefined && typeof input.text !== "string") invalid("context.query text must be a string");
    for (const field of [externalEntityId,property]) {
      if (field !== undefined && (typeof field !== "string" || !field.trim() || field.length > 128))
        invalid("context.query selector is invalid");
    }
    if (!["summary", "standard", "evidence"].includes(detail)) throw fail("invalid_request", "context.query detail must be summary, standard, or evidence");
    if (input.maxBytes !== undefined && (!Number.isInteger(input.maxBytes) || input.maxBytes < 256 || input.maxBytes > 262144)) throw fail("invalid_request", "context.query maxBytes must be an integer from 256 to 262144");
    if (input.maxAgeMs !== undefined && (!Number.isInteger(input.maxAgeMs) || input.maxAgeMs < 0 || input.maxAgeMs > 2_592_000_000)) throw fail("invalid_request", "context.query maxAgeMs must be an integer from 0 to 2592000000");
    if (input.allowStale !== undefined && typeof input.allowStale !== "boolean") throw fail("invalid_request", "context.query allowStale must be boolean");
    const siteRefs = input.siteRefs === undefined ? (siteRef ? [siteRef] : []) : input.siteRefs;
    if (!mode || !Array.isArray(siteRefs) || !siteRefs.length || (siteRef !== undefined && input.siteRefs !== undefined) ||
        new Set(siteRefs).size !== siteRefs.length || siteRefs.some(site=>typeof site!=="string" || !site))
      invalid("context.query requires one unambiguous site selector");
    if (siteRefs.length === 1 && siteRef === undefined) input = { ...input, siteRef:siteRefs[0] };
    if (siteRefs.length > 1 && mode !== "current") throw fail("invalid_request", "multi-site queries currently support current mode only");
    if (siteRefs.some((requestedSiteRef) => !context.siteRefs.includes(requestedSiteRef))) throw fail("scope_denied", "site is outside authority context");
    if (mode !== "search" && (!externalEntityId || !property)) throw fail("invalid_request", "context.query requires externalEntityId and property for this mode");
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) throw fail("invalid_request", "context.query limit outside allowed range");
    if (siteRefs.length > (input.limit ?? 100)) throw fail("limit_exceeded", "context.query cannot truncate requested sites");
    if (input.cursor !== undefined && (typeof input.cursor !== "string" || !input.cursor || input.cursor.length > 512)) throw fail("invalid_request", "context.query cursor outside allowed range");
    if (mode === "current" || mode === "explain") {
      if (mode === "current") return siteRefs.length > 1 ? this.#aggregateCurrent(context, { ...input, siteRefs }) : this.#current(context, input);
      return this.#decorateSlice(context, input, await explainCurrent(this.#store, input, { now: this.#clock }));
    }
    if (mode === "history") return this.#decorateSlice(context, input, await queryHistory(this.#store, input));
    if (mode === "asOf") {
      if (!input.asOf) throw fail("invalid_request", "asOf mode requires asOf");
      return this.#decorateSlice(context, input, await queryAsOf(this.#store, input));
    }
    if (mode === "search") {
      const text = String(input.text ?? "");
      if (text.length > 256) throw fail("invalid_request", "context.query search text exceeds 256 characters");
      const limit = input.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail("invalid_request", "context.query search limit outside allowed range");
      const needle = text.toLowerCase();
      const allowed = new Set(siteRefs);
      const state = this.#store.searchState ? await this.#store.searchState(siteRefs, needle, limit) : await readState(this.#store, ['worldRef','entities'], {}, true);
      const matches = state.matches ?? Object.values(state.entities).filter((entity) => allowed.has(entity.siteRef) && (entity.entityRef.toLowerCase().includes(needle) || String(entity.displayName ?? "").toLowerCase().includes(needle))).slice(0, limit).map((entity) => ({ entityRef: entity.entityRef, siteRef: entity.siteRef, displayName: entity.displayName }));
      const limitations = ["Search covers the authorized entity catalog only. An empty result cannot establish physical absence."];
      if (matches.length === limit) limitations.push("Search results are bounded by the requested limit.");
      return this.#decorateSlice(context, input, { status: matches.length ? "known" : "unknown", sourceRevision: materialSourceRevision(state), query: text, matches, limitations });
    }
    throw fail("unsupported_operation", `unsupported context query mode: ${mode}`);
  }

  #boundedQueryResponse(input, result) {
    const response = this.#applyFreshnessPolicy(input, { ...result, detail: input.detail ?? "standard" });
    if (input.maxBytes !== undefined && Buffer.byteLength(JSON.stringify(response), "utf8") > input.maxBytes) throw fail("limit_exceeded", "context.query response exceeds maxBytes");
    return response;
  }

  #applyFreshnessPolicy(input, result) {
    if (input.maxAgeMs === undefined || !["current", "explain"].includes(input.mode)) return result;
    const allowStale = input.allowStale === true;
    const qualify = (item) => {
      if (!item?.eventTime) return item;
      const ageMs = Math.max(0, this.#clock().valueOf() - new Date(item.eventTime).valueOf());
      if (ageMs <= input.maxAgeMs) {
        const accepted = { ...item, freshnessAccepted: true };
        // The caller can narrow a producer lifetime but may never lengthen it.
        if (!allowStale && item.freshnessState === "stale") {
          delete accepted.value;
          if (Array.isArray(item.contradictions)) accepted.contradictions = item.contradictions.map(({ value, ...ref }) => ref);
        }
        return accepted;
      }
      const conflict = item.knowledgeState === "conflicted";
      const qualified = { ...item, status: conflict ? "conflicted" : "stale", knowledgeState: conflict ? "conflicted" : "stale", freshnessState: "stale", freshnessAccepted: false, limitations: [...(item.limitations ?? []), "The evidence exceeds the caller's maximum acceptable age."] };
      if (!allowStale) {
        delete qualified.value;
        if (Array.isArray(qualified.contradictions)) qualified.contradictions = qualified.contradictions.map(candidate => {
          const reference = { ...candidate }; delete reference.value; return reference;
        });
        qualified.reason = "maximum_age_exceeded";
      }
      return qualified;
    };
    if (Array.isArray(result.items)) {
      const items = result.items.map(qualify);
      return { ...result, items, freshnessAccepted: items.every((item) => item.freshnessAccepted !== false), limitations: [...(result.limitations ?? []), ...(items.some((item) => item.freshnessAccepted === false) ? [allowStale ? "One or more items are stale under the caller's maximum acceptable age." : "One or more items exceed the caller's maximum acceptable age and their values were withheld."] : [])] };
    }
    return qualify(result);
  }

  async #aggregateCurrent(context, { siteRefs, externalEntityId, property }) {
    const state = await readState(this.#store, ['worldRef'], { projections: siteRefs.map(siteRef => `${siteRef}::${externalEntityId}::${property}`) }, true);
    const items = siteRefs.map((requestedSiteRef) => {
      const projection = state.projections[`${requestedSiteRef}::${externalEntityId}::${property}`];
      if (!projection) return { status: "unknown", knowledgeState: "unknown", siteRef: requestedSiteRef, entityRef: `${requestedSiteRef}::${externalEntityId}`, property, evidenceRefs: [], limitations: ["No accepted observation supports this site query."] };
      return qualifyProjection(projection, this.#clock(), this.#store);
    });
    const known = items.some((item) => item.status === "known");
    const conflicted = items.some((item) => item.status === "conflicted");
    return { profileId: PROFILE_ID, profileVersion: PROFILE_VERSION, sliceRef: randomUUID(), worldRef: state.worldRef, sourceRevision: materialSourceRevision(state), evaluatedAt: this.#clock().toISOString(), siteRefs, externalEntityId, property, status: conflicted ? "conflicted" : known ? "known" : "unknown", knowledgeState: conflicted ? "conflicted" : known ? "current" : "unknown", basis: known || conflicted ? "observed" : null, items, invalidationCursor: String(this.#eventSequence), limitations: ["Multi-site current results remain site-qualified; values are not merged across sites."] };
  }

  async #current(context, input) {
    if (!context.siteRefs.includes(input.siteRef)) throw fail("scope_denied", "site is outside authority context");
    const key = `${input.siteRef}::${input.externalEntityId}::${input.property}`;
    const state = await readState(this.#store, ['worldRef'], { projections: [key] }, true);
    const projection = state.projections[key];
    const base = { sliceRef: randomUUID(), worldRef: state.worldRef, sourceRevision: materialSourceRevision(state), evaluatedAt: this.#clock().toISOString(), siteRef: input.siteRef, invalidationCursor: String(this.#eventSequence), limitations: [] };
    if (!projection) return { ...base, status: "unknown", knowledgeState: "unknown", basis: null, reason: "no_accepted_observation", entityRef: `${input.siteRef}::${input.externalEntityId}`, property: input.property };
    return { ...base, ...qualifyProjection(projection, this.#clock(), this.#store) };
  }

  async #decorateSlice(context, input, result) {
    const state = await readState(this.#store, ['worldRef']);
    const status = result.status;
    return {
      ...result,
      sliceRef: randomUUID(),
      worldRef: state.worldRef,
      sourceRevision: result.sourceRevision ?? materialSourceRevision(await readState(this.#store, [], {}, true)),
      evaluatedAt: this.#clock().toISOString(),
      siteRef: input.siteRef,
      ...(input.externalEntityId ? { entityRef: `${input.siteRef}::${input.externalEntityId}` } : {}),
      ...(input.property ? { property: input.property } : {}),
      invalidationCursor: String(this.#eventSequence),
      knowledgeState: result.knowledgeState ?? (status === "stale" ? "stale" : status === "known" ? "current" : "unknown"),
      basis: result.basis ?? (status === "known" || status === "stale" ? "observed" : null),
      limitations: result.limitations ?? []
    };
  }

  async #preparedInputs(context, { siteRef, limit = 50, maxBytes } = {}) {
    if (!siteRef) throw fail("invalid_request", "context.getPreparedInputs requires siteRef");
    if (!context.siteRefs.includes(siteRef)) throw fail("scope_denied", "site is outside authority context");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail("invalid_request", "prepared input limit outside allowed range");
    if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 256 || maxBytes > 262144)) throw fail("invalid_request", "prepared input maxBytes must be an integer from 256 to 262144");
    const state = this.#store.preparedState ? await this.#store.preparedState(siteRef, limit) : await readState(this.#store, ['worldRef', 'projections', 'sources'], {}, true);
    const evaluatedAt = this.#clock();
    const revision = materialSourceRevision(state);
    const allInputs = Object.values(state.projections).filter((projection) => projection.siteRef === siteRef);
    const inputs = allInputs.slice(0, limit).map(projection => qualifyProjection(projection, evaluatedAt, this.#store));
    const sources = Object.values(state.sources).filter((source) => source.siteRef === siteRef).map((source) => ({ sourceRef: source.sourceRef, status: source.status, lastStatusReason: source.lastStatusReason ?? null, lastEventTime: source.lastEventTime ?? null }));
    return { profileId: PROFILE_ID, profileVersion: PROFILE_VERSION, worldRef: state.worldRef, siteRef, revision, sourceRevision: revision, evaluatedAt: evaluatedAt.toISOString(), invalidationCursor: String(this.#eventSequence), knowledgeState: inputs.some(item => item.knowledgeState === "conflicted") ? "conflicted" : inputs.some(item => item.knowledgeState === "current") ? "known" : inputs.length ? "stale" : "unknown", inputs, sources, hasMore: allInputs.length > limit, limitations: ["Prepared inputs are bounded current projections; they are not a complete prompt or conversation context.", ...(allInputs.length > limit ? ["Prepared inputs were truncated at the requested limit."] : [])] };
  }

  #boundedPreparedResponse(input, result) {
    if (input.maxBytes !== undefined && Buffer.byteLength(JSON.stringify(result), "utf8") > input.maxBytes) throw fail("limit_exceeded", "prepared input response exceeds maxBytes");
    return result;
  }

  async #grants(context) {
    const state = await readState(this.#store, ['worldRef']);
    const grant = this.#actionService?.getGrant(context.principalRef);
    const siteRefs = grant ? grant.siteRefs.filter((siteRef) => context.siteRefs.includes(siteRef)) : [...context.siteRefs];
    const capabilityRefs = siteRefs.length ? grant?.capabilityRefs ?? [] : [];
    // This is a scoped permission projection, not a World-data revision or a
    // local Human grant. Preserve permission generations even when terms recur.
    const sourceRevision = digest(JSON.stringify({ worldRef: state.worldRef, principalRef: context.principalRef, grantRevision: grant?.revision ?? null, siteRefs, capabilityRefs })).toString("hex");
    return { profileId: PROFILE_ID, profileVersion: PROFILE_VERSION, principalRef: context.principalRef, siteRefs, capabilityRefs, sourceRevision, limitations: capabilityRefs.length ? [] : ["No effect capability grant is activated in the current gateway tier."] };
  }

  #snapshotScope(context, input) {
    return JSON.stringify([context.authorityContextRef, context.principalRef, context.principalRevision, context.grantRevision,
      context.siteRefs, context.assistantRef, context.endpointRef, context.participantRefs, context.audienceRef, input.worldRef, input.executionEnvironmentRef]);
  }

  #snapshotSource() {
    const source = this.#actionService?.snapshot() ?? null;
    const json = JSON.stringify(source);
    if (Buffer.byteLength(json) > 16_384) throw fail('limit_exceeded', 'capability catalog exceeds snapshot limit');
    const sourceDigest = digest(json).toString('hex');
    if (this.#snapshotSourceDigest !== null && this.#snapshotSourceDigest !== sourceDigest) {
      for (const reference of this.#capabilitySnapshots.keys()) this.#invalidatedSnapshots.add(reference);
      // A source-wide change still needs an authorized watch selector. A null
      // selector is filtered out by both live delivery and scoped replay.
      // One event per principal reaches all its sites/contexts without exposing
      // another principal's scope or producing duplicates for shared authority.
      const principals = new Set([...this.#contexts.values()].map(context => context.principalRef));
      for (const principalRef of principals) this.#publishEvent({ type: 'capabilities.invalidated', principalRef, siteRef: null, reason: 'capability_source_changed', sourceRevision: sourceDigest });
    }
    this.#snapshotSourceDigest = sourceDigest;
    return { source: JSON.parse(json), digest: sourceDigest };
  }

  /** Trusted Studio review checks custody; this is not a Gateway wire operation. */
  assertApprovalSnapshot(binding) {
    const record = this.#capabilitySnapshots.get(binding?.snapshotRef);
    if (!record || record.sha256 !== binding.sha256) throw fail('snapshot_unavailable', 'original approval snapshot is unavailable');
    const scope = JSON.parse(record.scope), context = this.#contexts.get(scope[0]), principal = context && this.#principals.get(context.principalRef);
    if (!context || !principal || context.principalRevision !== principal.revision || context.grantRevision !== (this.#actionService?.getGrant(context.principalRef).revision ?? null)) throw fail('authority_context_invalidated', 'approval authority has changed');
    this.#assertSnapshot(record, context, { worldRef: scope[9], executionEnvironmentRef: scope[10] });
  }

  #assertSnapshot(record, context, input) {
    const now = this.#clock().valueOf();
    if (!Number.isFinite(now) || now < Date.parse(record.value.issuedAt) || now >= Date.parse(record.value.expiresAt)) throw fail('snapshot_expired', 'capability snapshot is no longer current');
    if (this.#capabilitySnapshots.get(record.value.snapshotRef) !== record || record.scope !== this.#snapshotScope(context, input)) throw fail('snapshot_unavailable', 'capability snapshot is unavailable in this scope');
    if (record.sourceDigest !== this.#snapshotSource().digest || this.#invalidatedSnapshots.has(record.value.snapshotRef) || input.worldRef !== this.#worldRef) throw fail('snapshot_stale', 'capability source changed; read a fresh snapshot');
  }

  #capabilitySnapshot(context, input, reference) {
    const now = this.#clock().valueOf();
    if (!Number.isFinite(now)) throw fail('snapshot_unavailable', 'trusted snapshot time is unavailable');
    const scope = this.#snapshotScope(context, input);
    if (reference !== undefined) {
      if (typeof reference !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(reference)) throw fail('invalid_request', 'snapshotRef must be a canonical UUID');
      const record = this.#capabilitySnapshots.get(reference);
      if (!record || record.scope !== scope) throw fail('snapshot_unavailable', 'capability snapshot is unavailable in this scope');
      this.#assertSnapshot(record, context, input); return record;
    }
    const current = this.#snapshotSource();
    for (const [key, record] of this.#capabilitySnapshots) {
      if (Date.parse(record.value.expiresAt) <= now) { this.#capabilitySnapshots.delete(key); this.#invalidatedSnapshots.delete(key); }
      else if (!this.#invalidatedSnapshots.has(key) && record.scope === scope && record.sourceDigest === current.digest) { this.#assertSnapshot(record, context, input); return record; }
    }
    if (this.#capabilitySnapshots.size >= this.#snapshotRetention) throw fail('limit_exceeded', 'capability snapshot retention is full');
    // The configured catalog is global. A newly issued binding still needs
    // an applicable grant before it can advertise an effect at any site.
    const grant = this.#actionService?.getGrant(context.principalRef);
    const permitted = grant?.siteRefs.some(site => context.siteRefs.includes(site));
    const capabilities = permitted ? current.source?.capabilities.filter(item => grant.capabilityRefs.includes(item.capabilityRef)) ?? [] : [];
    const value = { snapshotRef: randomUUID(), profileId: PROFILE_ID, profileVersion: PROFILE_VERSION, principalRef: context.principalRef, siteRefs: [...context.siteRefs], sourceRevision: context.grantRevision ?? 0, issuedAt: new Date(now).toISOString(), expiresAt: context.expiresAt, invalidationSequence: context.grantRevision ?? 0, capabilities, availability: capabilities.length ? 'configured' : 'none', limitations: capabilities.length ? [] : ['No effect capability is available in this scope.'] };
    const snapshotJson = JSON.stringify({ scope: JSON.parse(scope), sourceDigest: current.digest, snapshot: value });
    if (Buffer.byteLength(snapshotJson) > 32768) throw fail('limit_exceeded', 'retained capability snapshot exceeds byte limit');
    const record = deepFreeze({ scope, sourceDigest: current.digest, snapshotJson, sha256: digest(snapshotJson).toString('hex'), value });
    this.#capabilitySnapshots.set(value.snapshotRef, record); this.#assertSnapshot(record, context, input); return record;
  }

  #actionRequest(context, input) {
    const executionEnvironmentRef = input.executionEnvironmentRef ?? "test";
    return {
      principalRef: context.principalRef,
      capabilityRef: input.capabilityRef,
      capabilityVersion: input.capabilityVersion,
      deadline: new Date(Math.min(Date.parse(context.expiresAt), input.deadline ? Date.parse(input.deadline) : this.#clock().valueOf() + 30_000)).toISOString(),
      gatewayScope: {
        worldRef: input.worldRef,
        assistantRef: context.assistantRef,
        endpointRef: context.endpointRef,
        participantRefs: context.participantRefs,
        audienceRef: context.audienceRef
      },
      operation: input.capabilityOperation ?? input.operation,
      siteRef: input.siteRef,
      targetEntityId: input.targetEntityId,
      parameters: input.parameters,
      executionEnvironmentRef,
      idempotencyKey: input.idempotencyKey,
      approvalRequired: executionEnvironmentRef === "live" ? true : (input.approvalRequired ?? true),
      approvalRef: input.approvalRef
    };
  }

  #evaluate(context, input = {}) {
    if (!this.#actionService) return {
      profileId: PROFILE_ID, profileVersion: PROFILE_VERSION, outcome: "denied", capabilityRef: input.capabilityRef ?? null, siteRef: input.siteRef ?? null, rationaleCodes: ["effect_capabilities_not_activated"], requirements: [], limitations: ["No gateway effect capability is activated in the current development tier."]
    };
    const request = this.#actionRequest(context, input);
    const decision = this.#actionService.preview(request);
    return {
      profileId: PROFILE_ID,
      profileVersion: PROFILE_VERSION,
      ...decision,
      requirements: decision.outcome === "approval_required" ? ["runtime_human_approval"] : [],
      limitations: []
    };
  }

  async #invokeCapability(context, input = {}, assertCurrent = () => {}, phase = 'combined') {
    if (!this.#actionService) return { status: "denied", outcome: "denied", rationaleCodes: ["effect_capabilities_not_activated"] };
    if (!input.idempotencyKey) throw fail("invalid_request", "capabilities.invoke requires idempotencyKey");
    if (phase !== 'combined' && !input.snapshotRef) throw fail('invalid_request', 'trusted dispatch requires an explicit retained snapshotRef');
    const snapshot = this.#capabilitySnapshot(context, input, input.snapshotRef);
    const capability = snapshot.value.capabilities.find(item => item.capabilityRef === input.capabilityRef);
    if (!capability) return { status: 'denied', outcome: 'denied', rationaleCodes: ['capability_not_available'] };
    if (input.capabilityVersion !== undefined && input.capabilityVersion !== capability.schemaVersion) return { status: 'denied', outcome: 'denied', rationaleCodes: ['capability_version_mismatch'] };
    const current = () => { assertCurrent(); this.#assertSnapshot(snapshot, context, input); };
    const request = this.#actionRequest(context, input);
    request.capabilityVersion ??= capability.schemaVersion;
    const capabilitySnapshot = { snapshotRef: snapshot.value.snapshotRef, sha256: snapshot.sha256, expiresAt: snapshot.value.expiresAt, snapshotJson: snapshot.snapshotJson };
    const dispatchOptions = { assertCurrent: current, assertSnapshot: binding => {
      if (binding.snapshotRef !== snapshot.value.snapshotRef || binding.sha256 !== snapshot.sha256) throw fail('snapshot_unavailable', 'original snapshot binding is unavailable');
      current();
    } };
    if (phase === 'dispatch') {
      // Resolve an existing admission before any mutation. An action reference
      // alone is not authority: preserve its exact input, scope, approval and
      // retained snapshot. This branch never calls authorizeDispatch.
      if (typeof input.actionRef !== 'string' || !input.actionRef || input.actionRef.length > 128 || !input.snapshotRef) throw fail('invalid_request', 'trusted invocation requires original actionRef and snapshotRef');
      const original = await this.#actionService.getInvocation(input.actionRef);
      current();
      if (!original || original.principalRef !== context.principalRef || !context.siteRefs.includes(original.siteRef) ||
        original.requestFingerprint !== actionFingerprint(original) || original.requestFingerprint !== actionFingerprint(request) || original.idempotencyKey !== request.idempotencyKey ||
        original.approvalRef !== (request.approvalRef ?? null) || original.approvalRequired !== Boolean(request.approvalRequired || capability.approval === 'always') ||
        original.capabilitySnapshot?.snapshotRef !== capabilitySnapshot.snapshotRef || original.capabilitySnapshot?.sha256 !== capabilitySnapshot.sha256) {
        throw fail('admission_mismatch', 'invocation does not match an original scoped admission');
      }
      const action = await this.#actionService.dispatch(original.actionRef, dispatchOptions);
      current();
      return { status: action.status === 'succeeded' ? 'completed' : action.status, actionRef: action.actionRef, decision: action.decision, result: action.result ?? action, invocationEvidence: invocationEvidence(action) };
    }
    const admitted = await this.#actionService.authorizeDispatch(request, { assertCurrent: current, capabilitySnapshot });
    if (!admitted.action) {
      if (admitted.decision.outcome === 'approval_required' && !request.approvalRef) {
        const approval = await this.#actionService.requestGatewayApproval(request, { assertCurrent: current, capabilitySnapshot });
        current();
        if (approval) return { status: 'approval_required', ...admitted.decision, approvalRef: approval.approvalRef, approval };
      }
      return { status: 'denied', ...admitted.decision };
    }
    if (phase === 'admit') {
      current();
      // The durable producer record is admission evidence, not an effect result.
      return { status: admitted.action.status, actionRef: admitted.action.actionRef, decision: admitted.action.decision,
        duplicate: admitted.duplicate === true, admission: structuredClone(admitted.action) };
    }
    // Repeating a transport command reads its original disposition. It never
    // acquires a new permission to start an earlier admitted action.
    const action = admitted.duplicate ? admitted.action : await this.#actionService.dispatch(admitted.action.actionRef, dispatchOptions);
    current();
    const result = action.result ?? action;
    return { status: action.status === "succeeded" ? "completed" : action.status, actionRef: admitted.action.actionRef, decision: admitted.decision, result };
  }

  async #recoverAdmission(context, input, assertCurrent) {
    const unknown = reason => ({status:'unknown',actionRef:null,admissionEvidence:null,reason});
    if (!this.#actionService) return unknown('admission_not_found');
    const action = await this.#actionService.findAdmission(input.idempotencyKey);
    assertCurrent();
    if (!action || action.principalRef !== context.principalRef || !context.siteRefs.includes(action.siteRef) || action.executionEnvironmentRef !== input.executionEnvironmentRef) return unknown('admission_not_found');
    const scope = action.gatewayScope;
    if (!scope || scope.worldRef !== input.worldRef || scope.assistantRef !== context.assistantRef || scope.endpointRef !== context.endpointRef || scope.audienceRef !== context.audienceRef || !Array.isArray(scope.participantRefs) || !sameIdentityList(scope.participantRefs,context.participantRefs)) return unknown('admission_not_found');
    if (action.requestFingerprint !== input.requestFingerprint || action.approvalRequired !== input.approvalRequired || action.approvalRef !== input.approvalRef || action.capabilitySnapshot?.snapshotRef !== input.originalSnapshotRef) return unknown('admission_not_found');
    if (action.targetIdentity == null) return unknown('original_evidence_unavailable');
    const proof = admissionEvidence(action);
    if (JSON.parse(proof.capabilitySnapshot.snapshotJson).scope[0] !== context.authorityContextRef) return unknown('admission_not_found');
    assertCurrent();
    return {status:'known',actionRef:proof.actionRef,admissionEvidence:proof,reason:null};
  }

  async #getInvocation(context, { actionRef, executionEnvironmentRef, deadline } = {}, assertCurrent = () => {}) {
    if (!this.#actionService || !actionRef) return { status: "unknown", reason: "invocation_not_available" };
    const action = await this.#actionService.getInvocation(actionRef);
    assertCurrent();
    if (!action || !context.siteRefs.includes(action.siteRef) || action.principalRef !== context.principalRef || action.executionEnvironmentRef !== executionEnvironmentRef) return { status: "unknown", reason: "invocation_not_found" };
    const scope = action.gatewayScope;
    if (!scope || scope.worldRef !== this.#worldRef || scope.assistantRef !== context.assistantRef || scope.endpointRef !== context.endpointRef || scope.audienceRef !== context.audienceRef || !Array.isArray(scope.participantRefs) || !sameIdentityList(scope.participantRefs, context.participantRefs)) return { status: "unknown", reason: "invocation_not_found" };
    const reconciled = await this.#actionService.reconcile(actionRef, { assertCurrent,
      deadline: new Date(Math.min(Date.parse(context.expiresAt), deadline ? Date.parse(deadline) : Infinity)).toISOString() });
    assertCurrent();
    // Older target integrations did not declare a stable identity. Preserve
    // their existing status view without inventing a qualified proof.
    const evidence = reconciled.targetIdentity == null
      ? { invocationEvidenceUnavailable: 'original_target_identity_missing' }
      : { invocationEvidence: invocationEvidence(reconciled) };
    return { status: "known", action: reconciled, ...evidence };
  }

  #observeState(state, result, previousState) {
    if (this.#worldRef !== undefined && this.#worldRef !== state.worldRef) for (const reference of this.#capabilitySnapshots.keys()) this.#invalidatedSnapshots.add(reference);
    this.#worldRef = state.worldRef;
    for (const listener of this.#eventListeners) listener.check();
    const observation = result?.observation?.recordId ? state.observations.find((candidate) => candidate.recordId === result.observation.recordId) : null;
    if (observation) this.#publishEvent({ type: "context.invalidated", siteRef: observation.payload.siteRef, affectedRef: observation.payload.entityRef, reason: "observation_accepted", sourceRevision: state.revision });
    for (const source of Object.values(state.sources)) {
      const previous = previousState?.sources?.[source.sourceRef];
      if (previous && previous.status !== source.status && (source.status === "degraded" || source.status === "offline")) this.#publishEvent({ type: "provider.degraded", siteRef: source.siteRef, affectedRef: source.sourceRef, reason: source.lastStatusReason ?? source.status, sourceRevision: state.revision });
    }
    const priorAuditLength = previousState?.audit?.length ?? 0;
    for (const audit of state.audit.slice(priorAuditLength)) {
      if (audit.type !== "action.admitted" && audit.type !== "action.started" && audit.type !== "action.result" && audit.type !== "action.reconciled") continue;
      const action = state.actions[audit.actionRef];
      if (action) this.#publishEvent({ type: "action.updated", siteRef: action.siteRef, affectedRef: action.actionRef, reason: audit.type, sourceRevision: state.revision });
    }
  }

  #publishEvent(input) {
    for (const listener of this.#eventListeners) listener.check();
    if (this.#store.appendEvent) {
      this.#eventPersistenceQueue = this.#eventPersistenceQueue.then(async () => {
        await this.#eventReady;
        if (this.#eventFailure) throw this.#eventFailure;
        await this.#store.appendEvent(input, this.#clock);
      }).catch(error => { this.#eventFailure = error; for (const listener of this.#eventListeners) listener.close('event_persistence_unavailable'); });
      return;
    }
    const { type, principalRef = null, siteRef, affectedRef = null, reason, sourceRevision } = input;
    const event = { eventId: randomUUID(), type, cursor: String(++this.#eventSequence), sourceRevision, affectedRef, watch: (siteRef || principalRef) ? { siteRefs: siteRef ? [siteRef] : [], principalRefs: principalRef ? [principalRef] : [] } : null, reason, occurredAt: this.#clock().toISOString(), correlationId: randomUUID() };
    this.#eventPersistenceQueue = this.#eventPersistenceQueue.then(async () => {
      await this.#eventReady;
      if (this.#eventFailure) throw this.#eventFailure;
      await writeState(this.#store, state => {
        if (!state.audit.some(entry => entry.type === 'gateway.event' && entry.event?.eventId === event.eventId)) state.audit.push({ type: 'gateway.event', event, recordedAt: event.occurredAt });
      });
      this.#acceptEvent(event);
    }).catch(error => { this.#eventFailure = error; for (const listener of this.#eventListeners) listener.close('event_persistence_unavailable'); });
  }

  #acceptEvent(event) {
    if (this.#events.some(previous => previous.eventId === event.eventId)) return;
    this.#eventSequence = Math.max(this.#eventSequence, Number(event.cursor));
    this.#events.push(structuredClone(event));
    this.#events.sort((left, right) => Number(left.cursor) - Number(right.cursor));
    this.#events = this.#events.slice(-this.#eventRetention);
    for (const listener of this.#eventListeners) {
      if (listener.check() && (event.watch?.siteRefs.includes(listener.siteRef) || event.watch?.principalRefs.includes(listener.principalRef)) && Number(event.cursor) > listener.afterCursor) {
        listener.afterCursor = Number(event.cursor);
        try { listener.onEvent(structuredClone(event)); } catch { listener.close('stream_disconnected'); }
      }
    }
  }

  async openEventStream({ token, request, onReplay, onEvent, onClose }) {
    if (typeof onReplay !== "function" || typeof onEvent !== "function" || typeof onClose !== "function") throw fail("invalid_request", "event stream callbacks are required");
    const input = structuredClone(request);
    if (!input || input.operation !== "events.subscribe" || Object.hasOwn(input, "token")) throw fail("invalid_request", "event stream requires a bound subscription request");
    const result = await this.requestAuthenticated({ ...input, token });
    // Revalidate after asynchronous audit/replay work. Take the replay and install
    // the listener in the same synchronous turn so no accepted event is skipped.
    const context = this.authenticateAuthorityContext({ token, authorityContextRef: input.authorityContextRef });
    if (result.worldRef !== this.#worldRef) throw fail("scope_denied", "world changed during subscription");
    const replay = this.#eventReplay(context, input);
    if (replay.hasMore) {
      replay.events = [];
      replay.nextCursor = String(this.#eventSequence);
      replay.resyncRequired = true;
      replay.resyncReason = "replay_limit_exceeded";
    }
    let closed = false;
    let timeout;
    const close = (reason = "stream_closed") => {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      this.#eventListeners.delete(listener);
      try { onClose(reason); } catch { /* Disconnection cannot affect state admission. */ }
    };
    const check = () => {
      if (closed) return false;
      try {
        this.authenticateAuthorityContext({ token, authorityContextRef: input.authorityContextRef });
        if (result.worldRef !== this.#worldRef) throw fail("scope_denied", "world changed during subscription");
        return true;
      } catch (error) { close(error.code ?? "authority_context_invalidated"); return false; }
    };
    const listener = { siteRef: input.siteRef, principalRef: context.principalRef, afterCursor: Number(replay.nextCursor), onEvent, check, close };
    this.#eventListeners.add(listener);
    const lifetime = Math.min(30_000, new Date(context.expiresAt).valueOf() - this.#clock().valueOf());
    timeout = setTimeout(() => close(lifetime < 30_000 ? "authority_context_expired" : "stream_lifetime_exceeded"), Math.max(0, lifetime));
    timeout.unref?.();
    try { onReplay({ ...result, ...structuredClone(replay) }); } catch (error) { close("stream_disconnected"); throw error; }
    return close;
  }

  close() {
    this.#capabilitySnapshots.clear();
    this.#invalidatedSnapshots.clear();
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    for (const listener of this.#eventListeners) listener.close("provider_closed");
  }

  #onGrantChanged({ principalRef, revision }) {
    for (const context of this.#contexts.values()) if (context.principalRef === principalRef) {
      this.#publishEvent({ type: "authority.invalidated", principalRef, siteRef: null, affectedRef: principalRef, reason: "grant_revision_changed", sourceRevision: revision });
      this.#publishEvent({ type: "capabilities.invalidated", principalRef, siteRef: null, affectedRef: principalRef, reason: "grant_revision_changed", sourceRevision: revision });
    }
  }

  async #subscribeEvents(context, { siteRef, afterCursor = "0", limit = 100 } = {}) {
    await this.#eventPersistenceQueue;
    return this.#eventReplay(context, { siteRef, afterCursor, limit });
  }

  #eventReplay(context, { siteRef, afterCursor = "0", limit = 100 } = {}) {
    if (!siteRef) throw fail("invalid_request", "events.subscribe requires siteRef");
    if (!context.siteRefs.includes(siteRef)) throw fail("scope_denied", "site is outside authority context");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail("invalid_request", "events.subscribe limit outside allowed range");
    const cursor = Number(afterCursor);
    if (typeof afterCursor !== "string" || !/^(0|[1-9][0-9]*)$/.test(afterCursor) || !Number.isSafeInteger(cursor)) throw fail("invalid_request", "events.subscribe afterCursor must be a non-negative safe integer string");
    const earliest = this.#events.length ? Number(this.#events[0].cursor) : this.#eventSequence + 1;
    const resyncRequired = cursor < earliest - 1 || cursor > this.#eventSequence;
    const matching = resyncRequired ? [] : this.#events.filter((event) => Number(event.cursor) > cursor && (event.watch?.siteRefs.includes(siteRef) || event.watch?.principalRefs.includes(context.principalRef)));
    const events = matching.slice(0, limit);
    const nextCursor = events.length === limit ? events.at(-1).cursor : String(this.#eventSequence);
    return { profileId: PROFILE_ID, profileVersion: PROFILE_VERSION, principalRef: context.principalRef, siteRef, events, nextCursor, resyncRequired, hasMore: matching.length > limit, ...(resyncRequired ? { resyncReason: cursor > this.#eventSequence ? "cursor_ahead" : "cursor_expired" } : {}), limitations: ["This development binding carries bounded invalidation replay; it does not expose the unrestricted event bus."] };
  }

  async #publishTrace(context, { traceNamespace, events, requestId, correlationId, worldRef, executionEnvironmentRef } = {}) {
    if (typeof traceNamespace !== "string" || !/^lifestream\.[a-z0-9._-]+$/.test(traceNamespace)) throw fail("invalid_request", "traceNamespace must be a bounded lifestream namespace");
    if (!Array.isArray(events) || events.length < 1 || events.length > 100) throw fail("invalid_request", "trace.publish requires between 1 and 100 events");
    if (events.some((event) => !event || typeof event !== "object" || Array.isArray(event))) throw fail("invalid_request", "trace events must be objects");
    const encoded = JSON.stringify(events);
    if (Buffer.byteLength(encoded, "utf8") > 64 * 1024) throw fail("invalid_request", "trace batch exceeds the 64 KiB development limit");
    const traceBatchRef = randomUUID();
    await writeState(this.#store, (state) => state.audit.push({ type: "gateway.trace", traceBatchRef, principalRef: context.principalRef, siteRefs: [...context.siteRefs], traceNamespace, requestId, correlationId, worldRef, executionEnvironmentRef, events: structuredClone(events), recordedAt: this.#clock().toISOString() }));
    return { traceBatchRef, traceNamespace, acceptedEventCount: events.length, custody: "pwce_bounded_development", limitations: ["PWCE stores and returns custody metadata only; Lifestream owns trace semantics and interpretation."] };
  }

  async #restoreEvents() {
    const log = this.#store.readEventLog ? await this.#store.readEventLog(this.#eventRetention) : await (async () => {
      const state = await this.#store.load();
      const events = state.audit.filter(entry => entry.type === 'gateway.event' && entry.event).map(entry => entry.event).sort((a,b) => Number(a.cursor)-Number(b.cursor));
      return { worldRef: state.worldRef, events: events.slice(-this.#eventRetention), sequence: events.reduce((max,event) => Math.max(max,Number(event.cursor)||0),0) };
    })();
    this.#worldRef ??= log.worldRef;
    this.#eventSequence = Math.max(this.#eventSequence, log.sequence);
    this.#events = [...new Map([...log.events, ...this.#events].map(event => [event.eventId,event])).values()].sort((a,b) => Number(a.cursor)-Number(b.cursor)).slice(-this.#eventRetention);
  }

  async #evidence(context, { evidenceRef }) {
    if (!evidenceRef) throw fail("invalid_request", "evidence.get requires evidenceRef");
    const observation = this.#store.observation ? await this.#store.observation(evidenceRef) : (await this.#store.load()).observations.find(candidate => candidate.recordId === evidenceRef);
    if (!observation) return { status: "unknown", reason: "evidence_not_found" };
    if (!context.siteRefs.includes(observation.payload.siteRef)) throw fail("scope_denied", "evidence is outside authority context");
    return {
      status: "known",
      evidence: observation,
      sourceRef: observation.sourceId,
      eventTime: observation.eventTime,
      recordedAt: observation.recordedAt,
      dataClassification: observation.dataClassification,
      integrity: observation.integrity,
      transformationRefs: observation.provenance?.transformationRefs ?? [],
      limitations: ["Evidence is the accepted normalized observation; provider payload fields not retained after normalization are unavailable."]
    };
  }

  async auditIncidentAccess(details) {
    await this.#audit('incident.access', incidentAccessRecord(details));
  }

  async #audit(type, details) {
    await writeState(this.#store, (state) => state.audit.push({ type, ...details, recordedAt: this.#clock().toISOString() }));
  }
}

export const gatewayProfile = deepFreeze({ profileId: PROFILE_ID, profileVersion: PROFILE_VERSION, bundleId: "pwce-agent-gateway.bundle.v1", bundleVersion: "1.0.0", schemaStatus: "published", schemaDigest: "32c555ba675b61b4c1ec82245e314a8f6ca537484defbeb48b9fe1b6bdf4e2e2", operationCatalogVersion: "0.1.0", operationCatalogDigest: catalogDigest, compatibilityRange: { minimum: PROFILE_VERSION, maximum: "1.x" }, fixtures: [{ fixtureSetId: "pwce.shared.contract.vectors", fixtureSetVersion: "0.1.0", status: "published" }], health: { status: "development", custody: "bounded" }, operationCatalog });
