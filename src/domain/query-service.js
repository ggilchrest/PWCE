import { createHash } from "node:crypto";
import { canonicalize } from "../contract-foundation/canonical-json.js";
import { qualifyProjection } from "./observation-service.js";

function entityRef(siteRef, externalEntityId) {
  return `${siteRef}::${externalEntityId}`;
}

function matches(observation, { siteRef, externalEntityId, property }) {
  return observation.payload.siteRef === siteRef && observation.payload.entityRef === entityRef(siteRef, externalEntityId) && observation.payload.property === property;
}

function sortByEventTime(observations) {
  return [...observations].sort((left, right) => left.eventTime.localeCompare(right.eventTime));
}

function boundedLimit(value, fallback = 100) {
  const limit = value === undefined ? fallback : value;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("query limit must be an integer from 1 to 100");
  return limit;
}

function queryError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function decodeCursor(cursor, key, stateRevision) {
  if (cursor === undefined) return 0;
  if (typeof cursor !== "string" || cursor.length > 512) throw queryError("invalid_request", "query cursor is invalid");
  let decoded;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw Error();
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal:true }).decode(bytes));
  } catch { throw queryError("invalid_request", "query cursor is invalid"); }
  if (decoded?.version !== 1 || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0 ||
      (decoded.key !== key && decoded.key !== compactKey(key))) throw queryError("invalid_request", "query cursor does not match this query");
  if (decoded.sourceRevision !== stateRevision) throw queryError("cursor_stale", "query cursor is stale");
  return decoded.offset;
}

function matchingHistory(state, input) {
  return sortByEventTime(state.observations.filter((observation) => matches(observation, input)));
}

function sourceRevision(observations) {
  const relevant = observations.map((observation) => ({ recordId: observation.recordId, eventTime: observation.eventTime, value: observation.payload.value, quality: observation.payload.quality, freshnessMs: observation.payload.freshnessMs, recordedAt: observation.recordedAt, sourceId: observation.sourceId }));
  return createHash("sha256").update(JSON.stringify(relevant)).digest("hex");
}

const compactKey = key => "sha256:" + createHash("sha256").update(key).digest("hex");
function encodeCursor(key, offset, sourceRevision) {
  const encode = key => Buffer.from(JSON.stringify({ version: 1, key, offset, sourceRevision })).toString("base64url");
  // Existing usable cursors retain their exact bytes. Long UTF-8 selectors
  // previously produced an opaque cursor too large for the next request.
  const original = encode(key);
  return original.length <= 512 ? original : encode(compactKey(key));
}

function boundaryTime(value, label) {
  if (value === undefined) return undefined;
  const invalid = () => { throw queryError("invalid_request", label + " must be a valid timestamp with an explicit time zone"); };
  if (typeof value !== "string" || value.length > 40) invalid();
  const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3}0*)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  // Date.parse silently rolls an impossible day into the following month.
  // The store has millisecond precision. Never round a requested instant.
  const calendar = match && new Date(match[1]+"T00:00:00Z");
  const parsed = new Date(value);
  if (!calendar || !Number.isFinite(calendar.valueOf()) || calendar.toISOString().slice(0,10) !== match[1] ||
      !Number.isFinite(parsed.valueOf()) || parsed.toISOString().length !== 24) invalid();
  return parsed.toISOString();
}

function historyFromState(state, input) {
  const observations = matchingHistory(state, input);
  const {from,to} = input;
  const bounded = observations.filter((observation) => (!from || observation.eventTime >= from) && (!to || observation.eventTime <= to));
  const limit = boundedLimit(input.limit);
  const key = `${input.siteRef}::${input.externalEntityId}::${input.property}::${from ?? ""}::${to ?? ""}`;
  // Fingerprint the complete selected stream, including records outside the
  // requested time window. Cursors keep their existing invalidation semantics.
  // Reuse this request's stable order rather than filtering/sorting/hashing it
  // again for cursor validation and the response.
  const revision = sourceRevision(observations);
  const offset = decodeCursor(input.cursor, key, revision);
  const observationsPage = bounded.slice(offset, offset + limit);
  const hasMore = bounded.length > offset + limit;
  const result = { status: bounded.length ? "known" : "unknown", siteRef: input.siteRef, entityRef: entityRef(input.siteRef, input.externalEntityId), property: input.property, sourceRevision: revision, observations: observationsPage.map(summarizeObservation), hasMore, nextCursor: hasMore ? encodeCursor(key, offset + limit, revision) : null, limitations: hasMore ? ["History results are bounded by the requested limit; use nextCursor to continue within this source revision."] : [] };
  return { result, bounded };
}

function summarizeObservation(observation) {
  return { observationRef: observation.recordId, eventTime: observation.eventTime, recordedAt: observation.recordedAt, value: observation.payload.value, quality: observation.payload.quality, sourceRef: observation.sourceId, freshnessMs: observation.payload.freshnessMs };
}

async function historyFromStore(store, input, includeLatest = false) {
  const from = boundaryTime(input.from, 'from'), to = boundaryTime(input.to, 'to');
  if (from && to && from > to) throw queryError("invalid_request","from must not follow to");
  if (!store.historyPage) return historyFromState(await store.load(), { ...input, from, to });
  const limit = boundedLimit(input.limit);
  const key = `${input.siteRef}::${input.externalEntityId}::${input.property}::${from ?? ''}::${to ?? ''}`;
  const page = await store.historyPage({ ...input, from, to, limit, includeLatest }, revision => decodeCursor(input.cursor, key, revision));
  const hasMore = page.hasMore;
  return { result: { status: page.known ? 'known' : 'unknown', siteRef: input.siteRef, entityRef: entityRef(input.siteRef, input.externalEntityId), property: input.property, sourceRevision: page.revision, observations: page.observations.map(summarizeObservation), hasMore, nextCursor: hasMore ? encodeCursor(key, page.offset + limit, page.revision) : null, limitations: hasMore ? ['History results are bounded by the requested limit; use nextCursor to continue within this source revision.'] : [] }, bounded: page.latest };
}

export async function queryHistory(store, input) {
  return (await historyFromStore(store, input)).result;
}

export async function queryAsOf(store, input) {
  const asOf = boundaryTime(input.asOf, "asOf");
  if (!asOf) throw queryError("invalid_request", "asOf is required");
  // Choose from the complete time-bounded snapshot. Pagination only limits the
  // accompanying history page; it must never move the selected point in time.
  const { result: history, bounded } = await historyFromStore(store, { ...input, to: asOf }, true);
  const selected = bounded.at(-1);
  if (!selected) return { ...history, status: "unknown", knowledgeState: "unknown", basis: null, reason: "no_evidence_at_boundary", asOf };
  const latest = bounded.filter(observation => observation.eventTime === selected.eventTime);
  const values = new Map(latest.map(observation => [canonicalize(observation.payload.value), observation]));
  const contradictions = values.size > 1 ? [...values.values()].map(summarizeObservation) : [];
  const qualified = qualifyProjection({ ...summarizeObservation(selected), knowledgeState: values.size > 1 ? "conflicted" : "current", contradictions }, new Date(asOf));
  const boundary = { ...history, status: qualified.status, knowledgeState: qualified.knowledgeState, basis: "observed", asOf,
    eventTime: selected.eventTime, freshnessMs: qualified.freshnessMs, freshnessState: qualified.freshnessState, ageMs: qualified.ageMs,
    evidenceRefs: qualified.evidenceRefs, limitations: [...history.limitations, ...qualified.limitations] };
  if (values.size > 1) return { ...boundary, contradictions, limitations: [...boundary.limitations, "No single value is selected at this historical boundary."] };
  return { ...boundary, selected: summarizeObservation(selected) };
}

export async function explainCurrent(store, input, { now = () => new Date() } = {}) {
  if (store.currentEvidence) {
    const { projection, revision } = await store.currentEvidence(input);
    if (!projection) return { status: 'unknown', sourceRevision: revision, reason: 'no_accepted_observation', limitations: ['No accepted Observation supports this query.'] };
    return { ...qualifyProjection(projection, now(), store), sourceRevision: revision };
  }
  const state = await store.load();
  const key = `${entityRef(input.siteRef, input.externalEntityId)}::${input.property}`;
  const projection = state.projections[key];
  if (!projection) return { status: "unknown", sourceRevision: sourceRevision(matchingHistory(state, input)), reason: "no_accepted_observation", limitations: ["No accepted Observation supports this query."] };
  return { ...qualifyProjection(projection, now(), store), sourceRevision: sourceRevision(matchingHistory(state, input)) };
}
