import { initializeGatewayApprovals } from './gateway-approvals.js';
const $ = (id) => document.getElementById(id);
let entityId, property, selection = 0, readTicket = 0;
let availableSites = [];
const selectedSite = () => availableSites.find(site => site.siteRef === selectedSiteRef);
function selectReading() {
  const records = isAggregate() ? availableSites.flatMap(site => site.readings) : selectedSite()?.readings ?? [];
  const options = new Map(records.map(row => [JSON.stringify([row.externalEntityId,row.property]),row]));
  const select = $("reading-select");
  select.replaceChildren();
  for (const [key,row] of options) select.add(new Option(row.externalEntityId+" · "+row.property,key));
  if (!options.size) select.add(new Option("No configured readings",""));
  select.disabled = options.size <= 1;
  const prior = JSON.stringify([entityId,property]);
  if (options.has(prior)) select.value = prior;
  changeReading();
}
function urgentStatus(summary) {
  const target = $("urgent-source-status");
  const messages = {
    connected: "Urgent updates connected. Alert delivery still depends on your Assistant settings.",
    offline: "Urgent updates are offline. Check the source, then refresh.",
    degraded: "Some urgent updates are unavailable. Check the affected source.",
    capacity: "Urgent updates have reached capacity. New events may be refused. Ask the person managing this source to check its saved history.",
    unavailable: "Urgent updates are unavailable. Check the source connection."
  };
  target.hidden = !summary;
  target.dataset.state = summary?.status === 'connected' ? 'connected' : 'attention';
  target.textContent = summary ? (messages[summary.status] ?? messages.unavailable) : "";
}
function changeReading() {
  urgentStatus();
  selection++;
  readTicket++;
  [entityId,property] = JSON.parse($("reading-select").value || '[null,"state"]');
  $("entity-name").textContent = entityId ?? "—";
  $("property-name").textContent = entityId ? property : "—";
  latestRequest = latestApproval = null;
  for (const id of ["request-approval","approve","dispatch"]) $(id).disabled = true;
  $("preview").disabled = !selectedSite()?.lightControl || !entityId?.startsWith("light.") || property !== "state";
  $("action-result").textContent = $("preview").disabled ? "Choose an available primary light to preview an action." : "";
  $("explain").disabled = isAggregate() || !entityId;
  $("agent-result").textContent = $("explanation").textContent = "";
  $("agent-question").value = "";
  $("history").replaceChildren();
  for (const id of ["current-state","current-time","runtime-status","runtime-detail","observed-at","observation-ref","evidence-quality","evidence-detail","source-pill"]) $(id).textContent = "—";
}
const readingQuery = () => siteQuery() + "&" + new URLSearchParams({entityId,property});
let selectedSiteRef = "home.one";
let authorizedSiteRefs = ["home.one"];
let latestRequest = null;
let latestApproval = null;
const gatewayApprovals = initializeGatewayApprovals({ api, selectedSite: () => selectedSiteRef === '__all__' ? null : selectedSiteRef });

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { "content-type": "application/json" }, ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
}
function showAuth(error = "") { urgentStatus(); selection++; readTicket++; $("auth-panel").hidden = false; $("studio-shell").hidden = true; $("logout").hidden = true; $("auth-error").textContent = error; }
function showStudio() { $("auth-panel").hidden = true; $("studio-shell").hidden = false; $("logout").hidden = false; }
function setNotice(text, kind = "") { $("notice").textContent = text; $("notice").className = `notice ${kind}`; }
function formatDate(value) { return value ? new Date(value).toLocaleString() : "—"; }
function escapeHtml(value) { return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;"); }
function isAggregate() { return selectedSiteRef === "__all__"; }
function siteQuery() { return isAggregate() ? `siteRefs=${authorizedSiteRefs.map((siteRef) => encodeURIComponent(siteRef)).join(",")}` : `siteRef=${encodeURIComponent(selectedSiteRef)}`; }

async function refresh() {
  const ticket = ++readTicket;
  try {
    const aggregate = isAggregate();
    setNotice("Checking the selected reading…");
    const site = aggregate ? "" : "?siteRef=" + encodeURIComponent(selectedSiteRef);
    const [health, current, historyResult] = await Promise.all([
      api("/api/health" + site),
      entityId ? api("/api/context/current?" + readingQuery()) : {status:"unknown",reason:"No configured reading",items:[]},
      aggregate || !entityId ? null : api("/api/context/history?" + readingQuery() + "&limit=8")
    ]);
    if (ticket !== readTicket) return;
    urgentStatus(health.urgentConditions);
    const history = historyResult?.observations ?? [];
    const stateLabel = aggregate ? "Multiple sites" : current.status === "known" ? String(current.value) : current.status === "stale" ? "Stale" : current.status === "conflicted" ? "Conflicted" : "Unknown";
    const statusLabel = current.status === "known" ? "Known" : current.status === "stale" ? "Stale" : current.status === "conflicted" ? "Conflicted" : "Unknown";
    $("runtime-status").textContent = aggregate ? health.status : health.runtime?.status ?? health.status;
    const reason = health.runtime?.reason ?? "";
    const descriptions = {
      live_events_connected: "Receiving updates", state_synced: "Snapshot only",
      source_refresh_failed: "Waiting for a fresh reading", state_resynchronizing: "Refreshing after a connection change",
      websocket_subscribing: "Waiting for Home Assistant to confirm updates",
      websocket_connecting: "Connecting to Home Assistant", home_assistant_not_configured: "No source connected",
      reconnect_attempts_exhausted: "Connection lost. Check the source before restarting."
    };
    $("runtime-detail").textContent = aggregate ? health.unavailableSourceCount + " of " + health.sourceCount + " sources unavailable"
      : descriptions[reason] ?? (reason.startsWith("reconnect_scheduled") ? "Waiting to reconnect" : reason.replaceAll("_"," "));
    $("current-state").textContent = stateLabel;
    $("level").disabled = $("preview").disabled;
    $("current-time").textContent = aggregate ? `${current.items.length} site(s) · Values remain separate` : current.eventTime ? `${statusLabel} · Observed ${formatDate(current.eventTime)}` : current.reason;
    $("evidence-quality").textContent = current.status === "known" ? (current.quality ?? "nominal") : statusLabel;
    $("evidence-detail").textContent = aggregate ? current.items.map((item) => `${item.siteRef}: ${item.status}`).join(" · ") : current.sourceRef ?? "No accepted observation";
    $("source-pill").textContent = current.status === "known" && current.freshnessState === "unknown" ? "Age limit unknown" : statusLabel;
    $("source-pill").className = `status-pill ${current.status === "known" && current.freshnessState === "current" ? "success" : "warning"}`;
    $("observed-at").textContent = aggregate ? "See each site below" : formatDate(current.eventTime);
    $("observation-ref").textContent = aggregate ? current.items.flatMap((item) => item.evidenceRefs ?? []).join(", ") || "—" : current.observationRef ?? "—";
    $("history").innerHTML = aggregate ? current.items.map((item) => `<li><span>${escapeHtml(item.siteRef)}: ${escapeHtml(String(item.value ?? item.status))}</span><span class="muted">${escapeHtml(item.eventTime ? formatDate(item.eventTime) : "No evidence")}</span></li>`).join("") : history.length ? history.map((item) => `<li><span>${escapeHtml(String(item.value))}</span><span class="muted">${escapeHtml(formatDate(item.eventTime))}</span></li>`).join("") : '<li class="muted">No observations recorded.</li>';
    $("site-detail").textContent = aggregate ? "Readings are grouped by site." : "Reading from " + selectedSiteRef;
    setNotice("Runtime refreshed");
  } catch (error) { if (ticket !== readTicket) return; changeReading(); setNotice(`Unable to refresh: ${error.message}`, "error"); }
}

function requestPayload() { return { siteRef: selectedSiteRef, targetEntityId: entityId, parameters: { level: Number($("level").value) / 100 }, executionEnvironmentRef: "live", approvalRequired: true, idempotencyKey: `studio-${Date.now()}` }; }
$("explain").addEventListener("click", async () => { const ticket=selection; try { if (isAggregate()) { $("explanation").textContent = "Choose one Home site to explain a single current state. Aggregate values remain separate."; return; } const explanation = await api(`/api/context/explain?${readingQuery()}`); if (ticket!==selection) return; const evidence = explanation.evidenceRefs?.length ? ` Evidence: ${explanation.evidenceRefs.join(", ")}.` : ""; $("explanation").textContent = explanation.status === "unknown" ? (explanation.reason ?? "No explanation is available.") : `${explanation.status}; source ${explanation.sourceRef}; observed ${formatDate(explanation.eventTime)}.${evidence} ${(explanation.limitations ?? []).join(" ")}`; } catch (error) { if (ticket!==selection) return; $("explanation").textContent = error.message; } });
$("level").addEventListener("input", () => { $("level-output").value = `${$("level").value}%`; $("level-output").textContent = `${$("level").value}%`; });
$("preview").addEventListener("click", async () => { const ticket=selection; try { latestRequest = requestPayload(); const decision = await api("/api/actions/preview", { method: "POST", body: JSON.stringify(latestRequest) }); if (ticket!==selection) return; $("action-result").textContent = `${decision.outcome}: ${(decision.rationaleCodes ?? []).join(", ")}`; $("action-result").className = `action-result ${decision.outcome === "allowed" ? "success" : ""}`; $("request-approval").disabled = decision.outcome !== "approval_required" && decision.outcome !== "allowed"; } catch (error) { if (ticket!==selection) return; $("action-result").textContent = error.message; $("action-result").className = "action-result error"; } });
$("request-approval").addEventListener("click", async () => { const ticket=selection; try { const approval = await api("/api/approvals", { method: "POST", body: JSON.stringify(latestRequest) }); if (ticket!==selection) return; latestApproval=approval; $("action-result").textContent = `Approval requested: ${latestApproval.approvalRef}`; $("action-result").className = "action-result success"; $("approve").disabled = false; } catch (error) { if (ticket!==selection) return; $("action-result").textContent = error.message; $("action-result").className = "action-result error"; } });
$("approve").addEventListener("click", async () => { const ticket=selection; try { await api(`/api/approvals/${latestApproval.approvalRef}/approve`, { method: "POST" }); if (ticket!==selection) return; $("action-result").textContent = "Approved locally. Dispatch remains separately protected by the live-effects setting."; $("action-result").className = "action-result success"; $("approve").disabled = true; $("dispatch").disabled = false; } catch (error) { if (ticket!==selection) return; $("action-result").textContent = error.message; $("action-result").className = "action-result error"; } });
$("dispatch").addEventListener("click", async () => { const ticket=selection; try { if (!latestRequest || !latestApproval) throw new Error("Request and approve the action first."); const result = await api("/api/actions/dispatch", { method: "POST", body: JSON.stringify({ ...latestRequest, approvalRef: latestApproval.approvalRef }) }); if (ticket!==selection) return; const action = result.action ?? result; $("action-result").textContent = `Dispatch status: ${action.status ?? result.status}.`; $("action-result").className = `action-result ${action.status === "succeeded" ? "success" : action.status === "outcome_unknown" ? "warning" : "error"}`; } catch (error) { if (ticket!==selection) return; $("action-result").textContent = error.message; $("action-result").className = "action-result error"; } });
$("agent-form").addEventListener("submit", async (event) => { event.preventDefault(); const ticket=selection; const question = $("agent-question").value.trim(); if (!question) return; if (isAggregate() || !entityId) { $("agent-result").textContent = "Choose one Home site before asking the single-site Agent."; $("agent-result").className = "agent-result error"; return; } $("agent-result").textContent = "Retrieving authorized context…"; $("agent-result").className = "agent-result"; try { const result = await api("/api/agent/message", { method: "POST", body: JSON.stringify({ question, siteRef: selectedSiteRef, entityId, property }) }); if (ticket!==selection) return; const evidence = result.evidenceRefs.length ? ` Evidence: ${result.evidenceRefs.join(", ")}.` : " No supporting evidence was found."; $("agent-result").textContent = `${result.answer}${evidence} Mode: ${result.mode}.`; $("agent-result").className = "agent-result success"; } catch (error) { if (ticket!==selection) return; $("agent-result").textContent = error.message; $("agent-result").className = "agent-result error"; } });

async function loadSites() {
  const result = await api("/api/sites");
  const select = $("site-select");
  availableSites = result.sites;
  authorizedSiteRefs = result.sites.map((site) => site.siteRef);
  select.innerHTML = `${result.sites.length > 1 ? '<option value="__all__">All authorized sites</option>' : ""}${result.sites.map((site) => `<option value="${escapeHtml(site.siteRef)}">${escapeHtml(site.name === site.siteRef ? site.name : site.name + " (" + site.siteRef + ")")}</option>`).join("")}`;
  if (!result.sites.some((site) => site.siteRef === selectedSiteRef)) selectedSiteRef = result.sites[0]?.siteRef ?? "home.one";
  select.value = selectedSiteRef;
  select.disabled = result.sites.length < 2;
  $("site-detail").textContent = `${selectedSiteRef} · Site-qualified context`;
  selectReading();
  gatewayApprovals.reset(); await gatewayApprovals.load();
}
$("site-select").addEventListener("change", async event => {
  selectedSiteRef = event.target.value;
  selectReading();
  gatewayApprovals.reset();
  await Promise.all([gatewayApprovals.load(),refresh()]);
});
$("reading-select").addEventListener("change", () => { changeReading(); void refresh(); });
$("reading-refresh").addEventListener("click", () => void refresh());
async function bootstrap() { try { await api("/api/session"); showStudio(); await loadSites(); await refresh(); } catch (error) { setNotice(`Sign in required: ${error.message}`, "error"); showAuth(); } }
$("auth-form").addEventListener("submit", async (event) => { event.preventDefault(); const recoveryCode = $("auth-recovery").value.trim(); const username = $("auth-username").value.trim(); const password = $("auth-password").value; if (!recoveryCode && (!username || !password)) { showAuth("Enter your username and password, or provide a recovery code."); return; } const payload = recoveryCode ? { recoveryCode } : { username, password }; try { await api("/api/session", { method: "POST", body: JSON.stringify(payload) }); showStudio(); await loadSites(); await refresh(); } catch (error) { showAuth(error.message); } });
$("logout").addEventListener("click", async () => { await api("/api/session/logout", { method: "POST" }); gatewayApprovals.reset(); showAuth(); setNotice("Signed out of Studio"); });
bootstrap();
