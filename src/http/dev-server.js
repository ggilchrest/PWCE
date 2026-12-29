import { mkdir, readFile } from "node:fs/promises";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { readState } from '../runtime/storage-operations.js';
import { createServer } from "node:http";
import { basename, dirname, extname, join, resolve, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { StateStore } from "../runtime/state-store.js";
import { getHealth } from "../runtime/health.js";
import { getCurrent, getCurrentAggregate } from "../domain/observation-service.js";
import { queryHistory, explainCurrent } from "../domain/query-service.js";
import { createStudioService } from "../studio/studio-service.js";
import { createStudioAuthService, createStudioSessionRegistry, getStudioContext, isAllowedStudioOrigin, parseCookies } from "./studio-auth.js";
import {prepareProjectionInputs} from '../domain/projection-inputs.js';
import {prepareConditionSource} from "../conditions/condition-source.js";
import { createGatewayHttpBinding } from "./gateway-server.js";
import { MAX_TRANSPORT_BYTES, readJsonObjectBody, requireJsonContentType } from "./json-body.js";
import { BasicAgent } from "../agent/basic-agent.js";
import { SECURITY_HEADERS } from "./security-headers.js";
import {createIncidentReviewCheck} from './incident-review.js';
import {recordIncidentAccess,withIncidentAccessAudit} from "../incidents/access-audit.js";
import {recordingRuntimeView} from '../incidents/recording-runtime-view.js';
import {RecordingPolicyService} from '../incidents/recording-policy.js';

const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const studioRoot = join(root, "src", "studio");
const storageDirectory = join(root, ".dev", "pwce");
const defaultSQLitePath = join(storageDirectory, "state.sqlite");
const legacyJSONPath = join(storageDirectory, "state.json");

function storagePathKey(path) {
  if (process.platform !== 'win32') return path;
  // SQLite can remove trailing periods and spaces even after a namespace
  // prefix. Compare the reserved names with those Windows aliases folded.
  return toNamespacedPath(path).replace(/^(\\\\)\.\\/, '$1?\\').replace(/[ .]+(?=\\|$)/g, '').toLowerCase();
}

const reservedStoragePaths = new Map([
  [basename(storagePathKey(defaultSQLitePath)), { backend: 'sqlite', path: defaultSQLitePath }],
  [basename(storagePathKey(legacyJSONPath)), { backend: 'json', path: legacyJSONPath }]
]);

function storageIdentityUnavailable() {
  return Object.assign(new Error('Studio state path identity could not be confirmed'), { code: 'storage_path_identity_unavailable' });
}

function physicalStorageDirectory(path) {
  const missing = [];
  let directory = path;
  while (true) {
    try {
      const physical = realpathSync(directory);
      const identity = statSync(physical, { bigint: true });
      if (!identity.isDirectory()) throw storageIdentityUnavailable();
      // Resolve an existing ancestor even for a destination whose directory
      // does not yet exist. Never project through a dangling directory link.
      return { key: storagePathKey(join(physical, ...missing)), identity: missing.length ? null : identity };
    } catch (error) {
      const parent = dirname(directory);
      if (error.code !== 'ENOENT') throw error;
      if (parent === directory || lstatSync(directory, { throwIfNoEntry: false })) throw storageIdentityUnavailable();
      missing.unshift(basename(directory));
      directory = parent;
    }
  }
}

function sameStorageIdentity(left, right) {
  if (!left.ino || !right.ino) throw storageIdentityUnavailable();
  return left.dev === right.dev && left.ino === right.ino;
}

function reservedStudioDestination(path, backend) {
  if (path === ':memory:') return undefined;
  const visited = new Set();
  let target = resolve(path);
  while (true) {
    const key = storagePathKey(target);
    if (visited.has(key)) throw Object.assign(new Error('state_regular_file_required'), { code: 'state_regular_file_required' });
    visited.add(key);

    const leaf = lstatSync(target, { throwIfNoEntry: false, bigint: true });
    if (leaf?.isSymbolicLink()) {
      // SQLite never follows a file link, even if the target is missing.
      if (backend === 'sqlite') throw Object.assign(new Error('state_regular_file_required'), { code: 'state_regular_file_required' });
      target = resolve(realpathSync(dirname(target)), readlinkSync(target));
      continue;
    }

    const reserved = reservedStoragePaths.get(basename(key));
    if (reserved) {
      const requested = physicalStorageDirectory(dirname(target));
      const standard = physicalStorageDirectory(storageDirectory);
      if (requested.key === standard.key ||
          (requested.identity && standard.identity && sameStorageIdentity(requested.identity, standard.identity))) {
        return reserved;
      }
    }

    // A hard link can name a reserved file from a custom directory.
    if (leaf?.isFile() && leaf.nlink > 1n) {
      for (const entry of reservedStoragePaths.values()) {
        const file = statSync(entry.path, { throwIfNoEntry: false, bigint: true });
        if (!file?.isFile() || !sameStorageIdentity(leaf, file)) continue;
        if (backend === 'json' && entry.backend === 'json') {
          // An atomic JSON save replaces one directory entry and leaves the
          // other hard link stale. A reopen through the alias would lose updates.
          throw Object.assign(
            new Error('Studio cannot open a hard link to legacy JSON. Select the original state.json path or a verified independent copy.'),
            { code: 'storage_json_hardlink_alias' }
          );
        }
        return entry;
      }
    }
    return undefined;
  }
}

function createConfiguredStudioStore(env) {
  const backend = typeof env.PWCE_STORAGE_BACKEND === 'string' && !env.PWCE_STORAGE_BACKEND.trim()
    ? 'sqlite' : env.PWCE_STORAGE_BACKEND ?? 'sqlite';
  if (backend !== 'sqlite' && backend !== 'json') {
    throw Object.assign(new Error('unsupported storage backend'), { code: 'unsupported_storage_backend' });
  }
  const configuredPath = env.PWCE_STATE_PATH?.trim() ? env.PWCE_STATE_PATH : undefined;
  const reserved = configuredPath ? reservedStudioDestination(configuredPath, backend) : undefined;
  if (reserved && backend !== reserved.backend) {
    throw Object.assign(new Error('PWCE_STORAGE_BACKEND must match the reserved Studio state filename'), { code: 'storage_backend_path_mismatch' });
  }
  if ((!configuredPath || (reserved?.backend === 'sqlite' && !existsSync(defaultSQLitePath))) && existsSync(legacyJSONPath)) {
    throw new Error('Legacy state requires an explicit offline migration and PWCE_STATE_PATH selection');
  }
  if (backend === 'json' && !configuredPath) throw new Error('JSON rollback requires an explicit PWCE_STATE_PATH');
  if (reserved?.backend === 'json' && !existsSync(legacyJSONPath) && existsSync(defaultSQLitePath)) {
    throw Object.assign(new Error('SQLite state requires an explicit offline rollback before selecting legacy JSON'), { code: 'state_sqlite_rollback_required' });
  }
  return new StateStore({ backend, path: reserved?.path ?? configuredPath ?? defaultSQLitePath });
}

const contentTypes = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };

function json(res, status, value) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, "utf8") > MAX_TRANSPORT_BYTES) {
    res.writeHead(500, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    return res.end(JSON.stringify({ error: { code: "limit_exceeded", message: "response body exceeds the 1 MiB transport limit" } }));
  }
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(encoded);
}

export function errorPayload(message, code) {
  return { error: message, code: code ?? message };
}

export function issueStudioSession({ authorization, configuredToken, sessions, siteRefs, requiresHumanAuth = false }) {
  const bootstrapContext = getStudioContext({ authorization, configuredToken, sessions, siteRefs });
  if ((configuredToken || requiresHumanAuth) && !bootstrapContext) {
    const error = new Error("studio_authentication_required");
    error.code = "authentication_required";
    error.statusCode = 401;
    throw error;
  }
  const session = sessions.issue({ principalRef: bootstrapContext?.principalRef ?? "principal.studio", siteRefs: bootstrapContext?.siteRefs ?? siteRefs });
  return { session, transport: bootstrapContext ? "bearer_bootstrap" : "local_session" };
}

function requestFromPayload(payload, service) {
  return {
    ...payload,
    principalRef: payload.principalRef ?? "principal.studio",
    capabilityRef: payload.capabilityRef ?? "home.light.set_level",
    operation: payload.operation ?? "light.set_level",
    siteRef: payload.siteRef ?? service.siteRef,
    targetEntityId: payload.targetEntityId ?? service.entityId,
    executionEnvironmentRef: payload.executionEnvironmentRef ?? "live",
    idempotencyKey: payload.idempotencyKey ?? `studio-${Date.now()}`,
    approvalRequired: payload.executionEnvironmentRef === "live" ? true : (payload.approvalRequired ?? true)
  };
}

export async function listAuthorizedSites({ store, siteRefs }) {
  const state = await readState(store, ['sites','sources']);
  return siteRefs.map((siteRef) => ({ siteRef, name: state.sites[siteRef]?.name ?? siteRef, sources: Object.values(state.sources).filter((source) => source.siteRef === siteRef).map((source) => ({ sourceRef: source.sourceRef, status: source.status, lastStatusReason: source.lastStatusReason ?? null })) }));
}

export async function createStudioHttpServer({ env = process.env, store, service, conditionSource, projectionSources, objectProfile, incidents = null, incidentMediaPrincipals = [], recordingPolicySource = null, recordingRuntime = null } = {}) {
  const effectiveStore = store ?? createConfiguredStudioStore(env);
  let effectiveService,source,projections,objects,gatewayBinding,retiring;
  const retire=()=>{
    if(retiring)return retiring;
    const drain=source?.stop(),objectStop=objects?.close(),projectionStop=projections?.close();
    gatewayBinding?.gateway.close?.();
    return retiring=(async()=>{
      const settled=await Promise.allSettled([drain,objectStop,projectionStop,Promise.resolve().then(()=>effectiveService?.stop?.())]);
      if(!store)await effectiveStore.close?.();
      if(settled.some(row=>row.status==='rejected'))throw Error('studio_shutdown_incomplete');
    })();
  };
  try {
  effectiveService = service ?? await createStudioService({ store: effectiveStore, env });
  const sessions = createStudioSessionRegistry();
  const incidentView = createIncidentReviewCheck();
  const studioAuth = createStudioAuthService({ store: effectiveStore });
  if (recordingPolicySource && recordingPolicySource.store !== effectiveStore) throw new Error('Recording policies must use the current Studio store');
  const recordingPolicies = recordingPolicySource ?? new RecordingPolicyService({store: effectiveStore});
  const configuredUsername = env.PWCE_STUDIO_USERNAME;
  const configuredPassword = env.PWCE_STUDIO_PASSWORD;
  const configuredRecoveryCodes = env.PWCE_STUDIO_RECOVERY_CODES?.split(",").map((code) => code.trim()).filter(Boolean);
  if (configuredUsername !== undefined || configuredPassword !== undefined || configuredRecoveryCodes !== undefined) {
    if (configuredUsername === undefined || configuredPassword === undefined || !configuredRecoveryCodes?.length) throw new Error("Studio username, password, and recovery codes must be configured together");
    if (!(await studioAuth.hasAccount())) await studioAuth.initialize({ username: configuredUsername, password: configuredPassword, recoveryCodes: configuredRecoveryCodes });
  }
  const configuredStudioToken = env.PWCE_STUDIO_TOKEN ?? null;
  const gatewayPrincipalRef = env.PWCE_GATEWAY_PRINCIPAL_REF ?? "agent.fixture";
  const gatewaySiteRefs = (env.PWCE_GATEWAY_SITE_REFS ?? effectiveService.siteRefs.join(",")).split(",").filter(Boolean);
  const dispatcherToken = env.PWCE_GATEWAY_DISPATCHER_TOKEN ?? null;
  if (dispatcherToken !== null && [configuredStudioToken, configuredPassword, ...(configuredRecoveryCodes ?? [])].includes(dispatcherToken)) throw new Error('trusted dispatcher credential must be distinct from Studio credentials');
  source=await prepareConditionSource(effectiveStore,effectiveService.siteRefs,conditionSource);
  if(objectProfile!=null&&objectProfile.enabled!==false){
    const fields=['enabled','profileRef','recipientRef','authorize','inventory','capture','identify'];
    if(objectProfile.enabled!==true||Object.keys(objectProfile).some(k=>!fields.includes(k))||
        !env.PWCE_GATEWAY_TOKEN||typeof objectProfile.authorize!=='function'||
        ['inventory','capture','identify'].some(k=>objectProfile[k]!==undefined&&typeof objectProfile[k]!=='function')||
        !!objectProfile.capture!==!!objectProfile.inventory)throw Error('object_configuration_invalid');
    const {ObjectAssistance}=await import('../objects/object-service.js');
    objects=new ObjectAssistance({...objectProfile,store:effectiveStore,readOnly:!dispatcherToken});
  }
  gatewayBinding = createGatewayHttpBinding({ objects, conditions:source?.conditions??null, incidents, incidentMediaPrincipals, dispatcherToken, store: effectiveStore, token: env.PWCE_GATEWAY_TOKEN ?? null, principalRef: gatewayPrincipalRef, siteRefs: gatewaySiteRefs, actionService: effectiveService.actionService });
  if (effectiveService.actionService) {
    effectiveService.actionService.registerGrant({ principalRef: "principal.studio", siteRefs: [effectiveService.siteRef], capabilityRefs: ["home.light.set_level"] });
    if (env.PWCE_GATEWAY_TOKEN) effectiveService.actionService.registerGrant({ principalRef: gatewayPrincipalRef, siteRefs: [effectiveService.siteRef], capabilityRefs: ["home.light.set_level"] });
  }
  const basicAgent = new BasicAgent({ gateway: gatewayBinding.gateway, siteRefs: effectiveService.siteRefs, entityId: effectiveService.entityId });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (await gatewayBinding.handle(req, res, url.pathname)) return;
      if (url.pathname.startsWith("/api/")) {
        if (req.method === "POST" && url.pathname === "/api/session") {
          requireJsonContentType(req);
          const payload = await readJsonObjectBody(req);
          const identity = payload.recoveryCode
            ? await studioAuth.authenticateRecovery({ code: payload.recoveryCode })
            : await studioAuth.authenticate({ username: payload.username, password: payload.password });
          if (!identity) return json(res, 401, errorPayload("studio_authentication_failed", "authentication_failed"));
          const session = sessions.issue({ principalRef: identity.principalRef, siteRefs: effectiveService.siteRefs, authenticationMethod: identity.transport });
          res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": [`pwce_studio_session=${encodeURIComponent(session.sessionRef)}; HttpOnly; SameSite=Strict; Path=/`] });
          return res.end(JSON.stringify({ authenticated: true, transport: identity.transport, expiresAt: session.expiresAt }));
        }
        if (req.method === "GET" && url.pathname === "/api/session") {
          const current = sessions.get(parseCookies(req.headers.cookie).pwce_studio_session);
          if (current) return json(res, 200, { authenticated: true, transport: 'local_session', authenticationMethod: current.authenticationMethod, expiresAt: current.expiresAt });
          const { session, transport } = issueStudioSession({ authorization: req.headers.authorization, configuredToken: configuredStudioToken, sessions, siteRefs: effectiveService.siteRefs, requiresHumanAuth: await studioAuth.hasAccount() });
          res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": [`pwce_studio_session=${encodeURIComponent(session.sessionRef)}; HttpOnly; SameSite=Strict; Path=/`] });
          return res.end(JSON.stringify({ authenticated: true, transport, expiresAt: session.expiresAt }));
        }
        if (req.method === "POST" && url.pathname === "/api/session/logout") {
          const cookies = parseCookies(req.headers.cookie);
          if (cookies.pwce_studio_session && !isAllowedStudioOrigin(req.headers.origin, req.headers.host)) return json(res, 403, errorPayload("studio_origin_not_allowed", "origin_denied"));
          sessions.revoke(cookies.pwce_studio_session);
          res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": ["pwce_studio_session=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/"] });
          return res.end(JSON.stringify({ authenticated: false }));
        }
        const cookies = parseCookies(req.headers.cookie);
        const studioContext = getStudioContext({ authorization: req.headers.authorization, cookie: cookies.pwce_studio_session, configuredToken: configuredStudioToken, sessions, siteRefs: effectiveService.siteRefs });
        const incidentRoute = url.pathname === '/api/incidents' || url.pathname.startsWith('/api/incidents/');
        if (!studioContext) {
          if (incidentRoute) await recordIncidentAccess(gatewayBinding.gateway,{transport:'studio'},'denied','authentication_failed');
          const authenticationConfigured = Boolean(configuredStudioToken) || await studioAuth.hasAccount();
          return json(res, authenticationConfigured ? 401 : 503, errorPayload(authenticationConfigured ? "studio_authentication_required" : "studio_token_not_configured", authenticationConfigured ? "authentication_required" : "configuration_unavailable"));
        }
        if (req.method === "POST" && cookies.pwce_studio_session && !isAllowedStudioOrigin(req.headers.origin, req.headers.host)) {
          if (incidentRoute) await recordIncidentAccess(gatewayBinding.gateway,{transport:'studio',authority:studioContext},'denied','scope_denied');
          return json(res, 403, errorPayload("studio_origin_not_allowed", "origin_denied"));
        }
        const jsonPost = req.method === "POST" && (url.pathname === "/api/agent/message" || url.pathname === "/api/actions/preview" || url.pathname === "/api/actions/dispatch" || url.pathname === "/api/approvals" || url.pathname.endsWith("/approve"));
        if (jsonPost) requireJsonContentType(req);
        const requireSite = (siteRef) => { if (!studioContext.siteRefs.includes(siteRef)) { const error = new Error("site is outside Studio authority"); error.code = "scope_denied"; error.statusCode = 403; throw error; } };
        const requireCurrentReview = siteRef => {
          const fresh = getStudioContext({ authorization: req.headers.authorization, cookie: cookies.pwce_studio_session, configuredToken: configuredStudioToken, sessions, siteRefs: effectiveService.siteRefs });
          if (!fresh || fresh.principalRef !== studioContext.principalRef || (siteRef && !fresh.siteRefs.includes(siteRef))) throw Object.assign(new Error('Sign in again'), { code: 'authentication_required', statusCode: 401 });
          return fresh;
        };
        const authorizedJson = (response, status, value) => { const fresh = requireCurrentReview(); if (studioContext.siteRefs.some(site => !fresh.siteRefs.includes(site))) throw Object.assign(new Error('Sign in again'), {code:'authentication_required',statusCode:401}); return json(response, status, value); };
        if (url.pathname === '/api/recording-policies') {
          if (!configuredStudioToken && !await studioAuth.hasAccount()) throw Object.assign(new Error('Configure local authentication before managing recording policies.'), {statusCode: 403, code: 'recording_policy_authentication_required'});
          const siteRef = url.searchParams.get('siteRef'); requireSite(siteRef);
          const currentAuthority = () => requireCurrentReview(siteRef);
          if (req.method === 'GET') {
            const policies = await recordingPolicies.list({siteRef, currentAuthority});
            const view = recordingRuntimeView(recordingRuntime, policies, siteRef); currentAuthority();
            return authorizedJson(res, 200, {policies, ...view});
          }
          if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed.'), {statusCode: 405});
          requireJsonContentType(req); const body = await readJsonObjectBody(req, 8192);
          if (Object.keys(body).some(key => !['operation', 'input'].includes(key)) || body.input?.siteRef !== siteRef || !['save', 'permission'].includes(body.operation)) throw Object.assign(new Error('Invalid recording policy request.'), {statusCode: 422});
          const policy = body.operation === 'save' ? await recordingPolicies.save({input: body.input, currentAuthority}) : await recordingPolicies.setPermission({input: body.input, currentAuthority});
          return authorizedJson(res, 200, {policy, captureConnected: !!recordingRuntime});
        }
        if(incidentRoute){
          const audit={transport:'studio',authority:studioContext,siteRef:url.searchParams.get('siteRef')};
          const fail=(code,statusCode)=>Object.assign(new Error(({incident_not_configured:'Incident evidence is not configured.',incident_authentication_required:'Configure local authentication before reviewing evidence.',incident_not_found:'Incident route not found.',incident_media_permission_required:'Incident review permission is required.',invalid_request:'No retry options are supported.',method_not_allowed:'Method not allowed.'})[code]??code),{code,statusCode});
          return await withIncidentAccessAudit(gatewayBinding.gateway,audit,async admit=>{
            if(!incidents)throw fail('incident_not_configured',503);
            // Anonymous development sessions cannot access retained camera evidence.
            if(!configuredStudioToken&&!await studioAuth.hasAccount())throw fail('incident_authentication_required',403);
            const siteRef=audit.siteRef;
            const current=()=>{const fresh=requireCurrentReview(siteRef);audit.authority=fresh;if(['media','retry'].includes(audit.operation)&&!incidentMediaPrincipals.includes(fresh.principalRef))throw fail('incident_media_permission_required',403);return fresh;};
            const view=()=>{
              if(!effectiveService.siteRefs.includes(siteRef))throw fail('scope_denied',403);
              return incidentView({identity:current(),cookie:cookies.pwce_studio_session,siteRef,
                mediaPrincipals:incidentMediaPrincipals,incidents});
            };
            const compare=revision=>{
              if(typeof revision!=='string'||!/^([a-f0-9]{64})$/.test(revision))throw fail('invalid_request',422);
              const {review}=view();
              if(!review.validForMs||revision!==review.revision)throw fail('incident_review_changed',409);
              return review.validForMs;
            };
            requireSite(siteRef);current();
            if(!effectiveService.siteRefs.includes(siteRef))throw fail('scope_denied',403);
            if(req.method==='GET'&&url.pathname==='/api/incidents'){
              audit.operation='list';incidents.list([siteRef]);
              await admit();return authorizedJson(res,200,{...incidents.status(),...view()});
            }
            if(req.method==='POST'&&url.pathname==='/api/incidents/current'){
              audit.operation='get';
              requireJsonContentType(req);
              const body=await readJsonObjectBody(req,512);
              if(Object.keys(body).length!==1)throw fail('invalid_request',422);
              // No metadata, media or new authority is provided at this
              // heartbeat. Only disclosures write admission audit records.
              const validForMs=compare(body.revision);
              return authorizedJson(res,200,{current:true,validForMs});
            }
            const revision=req.headers['x-pwce-review-revision'];
            const recheck=()=>{
              current();
              if(!effectiveService.siteRefs.includes(siteRef))throw fail('scope_denied',403);
              if(revision!==undefined)compare(revision);
            };
            const match=/^\/api\/incidents\/(pwce%3Aincident%3A[a-f0-9-]+)\/(media|retry)$/i.exec(url.pathname);
            if(!match)throw fail('incident_not_found',404);
            const evidenceRef=decodeURIComponent(match[1]);Object.assign(audit,{evidenceRef,operation:match[2]});
            if(!incidentMediaPrincipals.includes(studioContext.principalRef))throw fail('incident_media_permission_required',403);
            if(match[2]==='retry'&&req.method==='POST'){
              requireJsonContentType(req);const body=await readJsonObjectBody(req,1024);if(Object.keys(body).length)throw fail('invalid_request',422);
              recheck();await admit();recheck();return authorizedJson(res,200,incidents.retry(evidenceRef,[siteRef]));
            }
            if(match[2]==='media'&&req.method==='GET'){
              recheck();incidents.get(evidenceRef,[siteRef]);await admit();recheck();
              const media=incidents.media(evidenceRef,[siteRef]);
              try { recheck(); } catch(error) { media.bytes.fill(0);throw error; }
              res.writeHead(200,{...SECURITY_HEADERS,'content-type':media.mime,'content-length':media.bytes.length,'cache-control':'no-store','x-pwce-content-sha256':media.sha256});return res.end(media.bytes);
            }
            throw fail('method_not_allowed',405);
          });
        }
        if (req.method === "GET" && url.pathname === "/api/health") {
          const requested = url.searchParams.get("siteRef");
          if (requested !== null) requireSite(requested);
          const siteRefs = requested ? [requested] : studioContext.siteRefs;
          const health = await getHealth(effectiveStore, { siteRefs });
          const site = requested ?? (siteRefs.includes(effectiveService.siteRef) ? effectiveService.siteRef : siteRefs[0]);
          const urgentConditions=source?.status(siteRefs);
          return authorizedJson(res, 200, { ...health, ...(urgentConditions?{urgentConditions}:{}), ...(site ? { runtime: effectiveService.runtimeStatus(site) } : {}) });
        }
        if (req.method === "GET" && url.pathname === "/api/sites") {
          const sites = await listAuthorizedSites({ store: effectiveStore, siteRefs: studioContext.siteRefs });
          return authorizedJson(res, 200, { sites: sites.map(site => ({
            ...site, readings: effectiveService.bindingsFor?.(site.siteRef) ?? [],
            lightControl: site.siteRef === effectiveService.siteRef && !!effectiveService.actionService
          })) });
        }
        if (req.method === "GET" && url.pathname === "/api/capabilities") return authorizedJson(res, 200, effectiveService.actionService?.snapshot() ?? { version: "1.0.0", capabilities: [] });
        if (req.method === "GET" && url.pathname === "/api/agent") return authorizedJson(res, 200, basicAgent.definition);
        if (req.method === "POST" && url.pathname === "/api/agent/message") {
          const input = await readJsonObjectBody(req);
          if (input.siteRef === undefined && studioContext.siteRefs.length !== 1)
            return authorizedJson(res, 422, errorPayload("Choose one home site.", "site_selection_required"));
          const siteRef = input.siteRef ?? studioContext.siteRefs[0];
          requireSite(siteRef);
          const answer = await basicAgent.answer({ ...input, siteRef });
          requireCurrentReview(siteRef);
          return authorizedJson(res, 200, answer);
        }
        if (req.method === "GET" && url.pathname === "/api/context/current") { const siteRefs = (url.searchParams.get("siteRefs") ?? "").split(",").filter(Boolean); if (siteRefs.length > 1) { siteRefs.forEach(requireSite); return authorizedJson(res, 200, await getCurrentAggregate(effectiveStore, { siteRefs, externalEntityId: url.searchParams.get("entityId") ?? effectiveService.entityId, property: url.searchParams.get("property") ?? "state" })); } const siteRef = url.searchParams.get("siteRef") ?? effectiveService.siteRef; requireSite(siteRef); return authorizedJson(res, 200, await getCurrent(effectiveStore, { siteRef, externalEntityId: url.searchParams.get("entityId") ?? effectiveService.entityId, property: url.searchParams.get("property") ?? "state" })); }
        if (req.method === "GET" && url.pathname === "/api/context/explain") { const siteRef = url.searchParams.get("siteRef") ?? effectiveService.siteRef; requireSite(siteRef); return authorizedJson(res, 200, await explainCurrent(effectiveStore, { siteRef, externalEntityId: url.searchParams.get("entityId") ?? effectiveService.entityId, property: url.searchParams.get("property") ?? "state" })); }
        if (req.method === "GET" && url.pathname === "/api/context/history") { const siteRef = url.searchParams.get("siteRef") ?? effectiveService.siteRef; requireSite(siteRef); const limitText = url.searchParams.get("limit"); const limit = limitText === null ? undefined : Number(limitText); const history = await queryHistory(effectiveStore, { siteRef, externalEntityId: url.searchParams.get("entityId") ?? effectiveService.entityId, property: url.searchParams.get("property") ?? "state", limit, cursor: url.searchParams.get("cursor") ?? undefined }); return authorizedJson(res, 200, history); }
        if (req.method === "POST" && url.pathname === "/api/actions/preview") {
          if (!effectiveService.actionService) return authorizedJson(res, 503, errorPayload("home_assistant_not_configured", "configuration_unavailable"));
          const request = requestFromPayload(await readJsonObjectBody(req), effectiveService); requireSite(request.siteRef); return authorizedJson(res, 200, effectiveService.actionService.preview(request));
        }
        if (req.method === "POST" && url.pathname === "/api/approvals") {
          const request = requestFromPayload(await readJsonObjectBody(req), effectiveService);
          requireSite(request.siteRef);
          return authorizedJson(res, 201, await effectiveService.approvalService.request({ request, requestedBy: "principal.studio", assertCurrent: () => requireCurrentReview(request.siteRef) }));
        }
        if (req.method === 'GET' && url.pathname === '/api/approvals') {
          if ([...url.searchParams.keys()].some(key => !['siteRef','limit','cursor'].includes(key) || url.searchParams.getAll(key).length !== 1)) return authorizedJson(res, 422, errorPayload('Invalid approval query', 'invalid_request'));
          const siteRef = url.searchParams.get('siteRef'); if (siteRef) requireSite(siteRef);
          const result = await effectiveService.approvalService.listGateway({ siteRefs: siteRef ? [siteRef] : studioContext.siteRefs, limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 20, after: url.searchParams.get('cursor') });
          requireCurrentReview(siteRef);
          return authorizedJson(res, 200, result);
        }
        const approvalMatch = url.pathname.match(/^\/api\/approvals\/([^/]+)\/approve$/);
        if (req.method === 'POST' && approvalMatch) {
          const state = await readState(effectiveStore, [], { approvals: [approvalMatch[1]] }), approval = state.approvals[approvalMatch[1]];
          if (!approval) return authorizedJson(res, 404, errorPayload('approval_not_found', 'not_found')); if (approval.siteRef) requireSite(approval.siteRef);
          if (!approval.gatewayReview) return authorizedJson(res, 200, await effectiveService.approvalService.approve({ approvalRef: approvalMatch[1], approvedBy: studioContext.principalRef, assertCurrent: () => requireCurrentReview(approval.siteRef) }));
          const body = await readJsonObjectBody(req);
          if (Object.keys(body).some(key => key !== 'confirmationDigest') || typeof body.confirmationDigest !== 'string') return authorizedJson(res, 422, errorPayload('Review the current request first', 'invalid_request'));
          const assertCurrent = () => {
            const fresh = getStudioContext({ authorization: req.headers.authorization, cookie: cookies.pwce_studio_session, configuredToken: configuredStudioToken, sessions, siteRefs: effectiveService.siteRefs });
            if (!fresh || fresh.principalRef !== studioContext.principalRef || fresh.authenticatedAt !== studioContext.authenticatedAt ||
              !['password','recovery_code'].includes(fresh.authenticationMethod) || !fresh.siteRefs.includes(approval.siteRef)) throw Object.assign(new Error('Sign in with your password or recovery code to approve Assistant requests'), { code: 'human_authentication_required', statusCode: 403 });
            gatewayBinding.gateway.assertApprovalSnapshot(approval.gatewaySnapshot);
          };
          assertCurrent();
          return authorizedJson(res, 200, await effectiveService.approvalService.approve({ approvalRef: approvalMatch[1], approvedBy: studioContext.principalRef,
            confirmationDigest: body.confirmationDigest, humanProof: { principalRef: studioContext.principalRef, authenticationMethod: studioContext.authenticationMethod, authenticatedAt: studioContext.authenticatedAt, verifiedAt: new Date().toISOString() }, assertCurrent }));
        }
        const approvalStatusMatch = url.pathname.match(/^\/api\/approvals\/([^/]+)$/);
        if (req.method === 'GET' && approvalStatusMatch) {
          const state = await readState(effectiveStore, [], { approvals: [approvalStatusMatch[1]] }), stored = state.approvals[approvalStatusMatch[1]];
          if (!stored) return authorizedJson(res, 404, errorPayload('approval_not_found', 'not_found')); if (stored.siteRef) requireSite(stored.siteRef);
          const approval = await effectiveService.approvalService.get({ approvalRef: approvalStatusMatch[1] }); requireCurrentReview(stored.siteRef);
          return authorizedJson(res, 200, approval);
        }
        if (req.method === "POST" && url.pathname === "/api/actions/dispatch") {
          if (!effectiveService.actionService) return authorizedJson(res, 503, errorPayload("home_assistant_not_configured", "configuration_unavailable"));
          const request = requestFromPayload(await readJsonObjectBody(req), effectiveService);
          requireSite(request.siteRef);
          const admitted = await effectiveService.actionService.authorizeDispatch(request, { assertCurrent: () => requireCurrentReview(request.siteRef) });
          if (!admitted.action) return authorizedJson(res, 403, admitted);
          const result = await effectiveService.actionService.dispatch(admitted.action.actionRef, { assertCurrent: () => requireCurrentReview(request.siteRef) });
          return authorizedJson(res, 202, { decision: admitted.decision, action: result });
        }
        const actionMatch = url.pathname.match(/^\/api\/actions\/([^/]+)$/);
        if (req.method === "GET" && actionMatch) {
          const state = await readState(effectiveStore, [], { actions: [actionMatch[1]] });
          const action = state.actions[actionMatch[1]]; if (action) requireSite(action.siteRef);
          return action ? authorizedJson(res, 200, action) : authorizedJson(res, 404, errorPayload("action_not_found", "not_found"));
        }
        const evidenceMatch = url.pathname.match(/^\/api\/evidence\/([^/]+)$/);
        if (req.method === "GET" && evidenceMatch) { const evidence = effectiveStore.observation ? await effectiveStore.observation(evidenceMatch[1]) : (await effectiveStore.load()).observations.find(candidate => candidate.recordId === evidenceMatch[1]); if (!evidence) return authorizedJson(res, 404, errorPayload("evidence_not_found", "not_found")); requireSite(evidence.payload.siteRef); return authorizedJson(res, 200, { status: "known", evidence }); }
        return authorizedJson(res, 404, errorPayload("route_not_found", "not_found"));
      }
      const requested = url.pathname === "/" ? "/index.html" : url.pathname;
      const file = resolve(studioRoot, `.${requested}`);
      if (!file.startsWith(`${studioRoot}/`)) return json(res, 404, errorPayload("not_found", "not_found"));
      const content = await readFile(file);
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": contentTypes[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(content);
    } catch (error) {
      json(res, error.statusCode ?? (/not found/i.test(error.message) ? 404 : 400), errorPayload(error.message, error.code ?? "request_failed"));
    }
  });
  projections=await prepareProjectionInputs(effectiveStore,effectiveService.siteRefs,projectionSources,
    ()=>server.listening&&!retiring);
  await objects?.start();
  await source?.start();
  server.once("close",()=>{void retire().catch(()=>{});});
  let closing;
  const close=()=>{
    if(closing)return closing;
    const input=source?.stop(),objectStop=objects?.close(),projectionStop=projections?.close();
    closing=(async()=>{
      const listener=new Promise((resolve,reject)=>{
        server.close(error=>error&&error.code!=='ERR_SERVER_NOT_RUNNING'?reject(error):resolve());
        server.closeAllConnections();
      });
      const results=await Promise.allSettled([input,listener,objectStop,projectionStop]);
      await retire();
      if(results.some(r=>r.status==='rejected'))throw Error('studio_shutdown_incomplete');
    })();
    return closing;
  };
  return { server, store: effectiveStore, service: effectiveService, close,
    ...(projections?{projectionSources:projections.inputs}:{}) };
  } catch (error) { await retire();throw error; }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PWCE_STUDIO_PORT ?? 4173);
  const host = process.env.PWCE_STUDIO_HOST ?? "127.0.0.1";
  const { server } = await createStudioHttpServer();
  await mkdir(join(root, ".dev", "pwce"), { recursive: true });
  server.listen(port, host, () => console.log(`PWCE Studio listening at http://${host}:${port}`));
}
