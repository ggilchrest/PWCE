const $ = name => document.getElementById('recording-' + name);
let epoch = 0, revision = 0, sites = [], busy = false;
const node = (tag, text, className) => {const n = document.createElement(tag); n.textContent = text; if (className) n.className = className; return n;};
function reset() {$('form').reset(); $('zone').readOnly = false; $('heading').textContent = 'Add a camera zone'; revision = 0;}
function hide() {$('runtime').textContent = 'Recorder status hidden. Refresh to check the current host. Device permission, an approved binding and an exclusive lease are required for capture.'; epoch++; reset(); $('list').replaceChildren(); $('content').hidden = true; $('source').replaceChildren(); $('status').textContent = 'Settings hidden. Select Refresh settings when your display is private.';}
function controls(value) {busy = value; for (const button of document.querySelectorAll('#recording-content button')) button.disabled = value; $('refresh').disabled = value;}
async function api(path, options = {}) {
  const response = await fetch(path, {...options, headers: {'content-type': 'application/json'}, cache: 'no-store'});
  if (!response.ok) {const data = await response.json().catch(() => ({})); if ([401, 403].includes(response.status)) hide(); throw Error(data.code === 'recording_policy_revision_conflict' ? 'This zone changed. Refresh settings before trying again.' : data.code === 'recording_policy_source_unavailable' ? 'Choose a registered source in this site.' : data.error ?? 'Settings unavailable. Sign in again.');}
  return response.json();
}
const path = site => '/api/recording-policies?siteRef=' + encodeURIComponent(site);
async function change(operation, input) {
  if (busy) return; const version = epoch; controls(true);
  try {await api(path(input.siteRef), {method: 'POST', body: JSON.stringify({operation, input})}); if (version !== epoch) return; await load();}
  catch (error) {if (version === epoch || $('content').hidden) $('status').textContent = error.message;}
  finally {controls(false);}
}
function edit(record) {
  reset(); revision = record.revision; $('zone').value = record.zoneRef; $('zone').readOnly = true; $('heading').textContent = 'Edit camera zone';
  for (const [field, value] of Object.entries({label: record.label, source: record.sourceRef, resource: record.cameraResourceRef, events: record.eventClasses.join(', '), quota: record.quotaBytes / 1048576, pre: record.policy.preRollSeconds, post: record.policy.postRollSeconds, segment: record.policy.maxSegmentSeconds, retention: record.policy.retentionDays})) $(field).value = value;
  $('label').focus();
}
async function load() {
  hide(); const site = $('site').value, version = epoch; if (!site) return;
  $('status').textContent = 'Loading recording policies…';
  try {
    const data = await api(path(site)); if (version !== epoch) return;
    for (const source of sites.find(s => s.siteRef === site)?.sources ?? []) {const option = node('option', source.sourceRef); option.value = source.sourceRef; $('source').append(option);}
    const runtime = data.runtime;
    $('runtime').textContent = !data.captureConnected ? 'No capture runner is connected to this Studio. Saving or allowing a policy does not start a camera.' : runtime?.unavailable || !runtime?.available ? 'The connected recorder host is unavailable. Capture is not confirmed.' : !runtime.enabled ? 'A recorder host is connected, but capture is disabled at the host. Policy permission alone cannot start it.' : 'The recorder checks both permissions and the approved device. Refresh to see the latest status for each zone.';
    const labels = {disabled: 'Capture disabled', unbound: 'No approved host binding', awaitingResource: 'Waiting for device permission or lease', awaitingPolicy: 'Waiting for current policy', awaitingFrames: 'Waiting for first frame', running: 'Recording', stopping: 'Stopping capture', unavailable: 'Capture unavailable'};
    for (const record of data.policies) {
      const observed = runtime?.zones?.find(zone => zone.zoneRef === record.zoneRef);
      const capture = !data.captureConnected ? 'No capture runner connected' : observed?.reason === 'captureStopUnconfirmed' ? 'Capture shutdown unconfirmed; device unavailable' : labels[observed?.status] ?? 'Capture unavailable';
      const card = node('article', '', 'card'); card.append(node('h2', record.label), node('p', record.zoneRef + ' · ' + record.sourceRef), node('p', 'Camera: ' + record.cameraResourceRef), node('p', `Observation ${record.observationAllowed ? 'allowed' : 'off'} · Recording ${record.recordingAllowed ? 'allowed' : 'off'} · ${capture}${observed?.evidenceKind === 'stillFrame' ? ' · Still images only' : observed?.evidenceKind === 'syntheticStill' ? ' · Synthetic frames' : observed?.evidenceKind === 'continuousClip' ? ' · Video clip recorder' : ''}`), node('p', `Requested ${record.policy.preRollSeconds}s before / ${record.policy.postRollSeconds}s after; maximum ${record.policy.maxSegmentSeconds}s. Retain ${record.policy.retentionDays} days; ${record.quotaBytes / 1048576} MiB quota.`));
      if(record.recordingAllowed&&!record.observationAllowed)card.append(node('p','Recording is on hold until observation is allowed for this zone.','notice'));
      if(record.observationAllowed&&!record.recordingAllowed)card.append(node('p','Observation alone cannot retain incident media.','muted'));
      const actions = node('div', '', 'action-controls'), editButton = node('button', 'Edit settings', 'button secondary'); editButton.onclick = () => edit(record); actions.append(editButton);
      for (const permission of ['observation', 'recording']) {const allowed = record[permission + 'Allowed'], button = node('button', (allowed ? 'Withdraw ' : 'Allow ') + permission + ' permission', 'button secondary'); button.onclick = () => change('permission', {siteRef: site, zoneRef: record.zoneRef, permission, allowed: !allowed, expectedRevision: record.revision}); actions.append(button);}
      card.append(actions); $('list').append(card);
    }
    $('content').hidden = false; $('status').textContent = data.policies.length + ' zone policy record(s). Recorder status is a snapshot; refresh to check again.';
  } catch (error) {if (version === epoch || $('content').hidden) $('status').textContent = error.message;}
}
$('form').onsubmit = event => {event.preventDefault(); change('save', {siteRef: $('site').value, zoneRef: $('zone').value, label: $('label').value, sourceRef: $('source').value, cameraResourceRef: $('resource').value, eventClasses: $('events').value.split(',').map(s => s.trim()).filter(Boolean), quotaBytes: Number($('quota').value) * 1048576, policy: {preRollSeconds: Number($('pre').value), postRollSeconds: Number($('post').value), maxSegmentSeconds: Number($('segment').value), retentionDays: Number($('retention').value)}, expectedRevision: revision});};
$('refresh').onclick = load; $('hide').onclick = hide; $('cancel').onclick = reset; $('site').onchange = hide;
window.addEventListener('blur', hide); window.addEventListener('pagehide', hide); document.addEventListener('visibilitychange', () => {if (document.hidden) hide();});
try {({sites} = await api('/api/sites')); for (const site of sites) {const option = node('option', site.name + ' (' + site.siteRef + ')'); option.value = site.siteRef; $('site').append(option);} $('status').textContent = 'Select Refresh settings when your display is private.';} catch (error) {$('status').textContent = error.message;}
