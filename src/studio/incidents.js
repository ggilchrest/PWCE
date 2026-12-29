const $ = id => document.getElementById('incident-' + id);
const list = $('list'), status = $('status'), site = $('site');
const hidden = 'Evidence hidden. Select Refresh incidents to review again.';
const changed = 'Access or evidence changed. Refresh incidents to review the current records.';
let current;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function hide(message = hidden) {
  const old = current;
  current = null;
  if (old) {
    clearTimeout(old.expire);
    clearTimeout(old.check);
    old.controller.abort();
    for (const clear of old.disposers) clear();
    old.disposers.clear();
  }
  list.replaceChildren();
  status.textContent = message;
}

function visible(view) {
  return current === view && !document.hidden && view.site === site.value &&
    !view.controller.signal.aborted && performance.now() < view.until;
}

async function api(path, options = {}) {
  const response = await fetch(path, {...options, headers: {'content-type':'application/json', ...options.headers}, cache:'no-store'});
  if (response.ok) return response;
  const data = await response.json().catch(() => ({}));
  throw Object.assign(Error(data.error ?? 'Incident review unavailable. Sign in again.'), {status:response.status});
}

function unavailable(view, error) {
  if (view !== current) return;
  if (error?.status === 401) site.replaceChildren();
  hide(error?.status === 401 ? 'Evidence hidden. Sign in again.' : changed);
}

// Authorization is bounded by the start of the check. A stalled or queued
// response cannot extend the old deadline, even while media is downloading.
function schedule(view, started, validForMs) {
  if (!visible(view) || !Number.isSafeInteger(validForMs) || validForMs < 1 ||
      validForMs > 2500 || started + validForMs <= performance.now()) throw Error(changed);
  if (started < view.checkedAt) return;
  view.checkedAt = started;
  view.until = started + validForMs;
  clearTimeout(view.expire);
  clearTimeout(view.check);
  const remaining = view.until - performance.now();
  view.expire = setTimeout(() => unavailable(view), remaining);
  if (remaining > 300) view.check = setTimeout(() => void verify(view), Math.min(1000, remaining / 2));
}

async function verify(view) {
  if (!visible(view)) return false;
  const started = performance.now();
  try {
    const response = await api('/api/incidents/current' + view.query, {
      method:'POST', body:JSON.stringify({revision:view.review.revision}), signal:view.controller.signal
    });
    const check = await response.json();
    if (check.current !== true) throw Error(changed);
    schedule(view, started, check.validForMs);
    return true;
  } catch (error) {
    unavailable(view, error);
    return false;
  }
}

async function checkedMedia(response, expected) {
  if (!expected || expected.mime !== response.headers.get('content-type') ||
      Number(response.headers.get('content-length')) !== expected.bytes ||
      response.headers.get('x-pwce-content-sha256') !== expected.sha256 ||
      expected.bytes < 1 || expected.bytes > 67108864 || !['video/mp4','video/webm','image/jpeg','image/png'].includes(expected.mime)) {
    await response.body?.cancel();
    throw Error('Media could not be verified.');
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  try {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hex = Array.from(digest, byte => byte.toString(16).padStart(2,'0')).join('');
    if (bytes.length !== expected.bytes || hex !== expected.sha256) throw Error('Media could not be verified.');
    return new Blob([bytes], {type:expected.mime});
  } finally { bytes.fill(0); }
}

function mediaControls(view, item, path, card) {
  const review = node('button','Review media','button primary');
  const close = node('button','Close media','button secondary');
  const area = node('div'), message = node('p'), controls = node('div',null,'action-controls');
  message.setAttribute('role','status');
  let url, download;
  function clear() {
    download?.abort();
    download = null;
    for (const element of area.querySelectorAll('img,video')) {
      element.pause?.();
      element.removeAttribute('src');
      element.load?.();
    }
    if (url) URL.revokeObjectURL(url);
    url = null;
    area.replaceChildren();
    review.disabled = false;
  }
  view.disposers.add(clear);
  review.onclick = async () => {
    if (!visible(view)) return unavailable(view);
    clear();
    const pending = new AbortController();
    download = pending;
    review.disabled = true;
    message.textContent = 'Checking retained media…';
    try {
      const response = await api(path + '/media' + view.query, {signal:pending.signal, headers:view.headers});
      const blob = await checkedMedia(response, item.media);
      if (pending.signal.aborted || !await verify(view) || !visible(view) || pending.signal.aborted) return;
      url = URL.createObjectURL(blob);
      const media = node(blob.type.startsWith('video/') ? 'video' : 'img');
      if (media.tagName === 'VIDEO') {
        media.controls = true;
        media.preload = 'metadata';
      } else media.alt = 'Retained incident evidence';
      media.onerror = () => {
        if (pending.signal.aborted) return;
        clear();
        message.textContent = 'This browser could not display the retained media.';
      };
      media.src = url;
      area.append(media);
      message.textContent = 'Media loaded from retained custody.';
    } catch (error) {
      if (pending.signal.aborted) return;
      if ([401,403,409].includes(error.status)) return unavailable(view, error);
      if (visible(view)) message.textContent = 'Unable to verify or load this media. Refresh incidents to try again.';
    } finally {
      if (!pending.signal.aborted && visible(view)) review.disabled = false;
    }
  };
  close.onclick = () => { clear(); message.textContent = 'Media closed.'; };
  controls.append(review, close);
  card.append(controls, message, area);
}

// Only video has a retained interval. Keep the exact times and recorder
// limitations visible alongside the missing edges of that interval.
function missingTime(item) {
  const start = Date.parse(item.media.actualStart), end = Date.parse(item.media.actualEnd);
  const before = start - Date.parse(item.windowStart), after = Date.parse(item.windowEnd) - end;
  if (!(start < end && before >= 0 && after >= 0)) return '';
  const duration = ms => ms === 1000 ? '1 second' : (ms / 1000) + ' seconds';
  if (before && after) return 'First ' + duration(before) + ' and last ' + duration(after);
  if (before) return 'First ' + duration(before);
  return after ? 'Last ' + duration(after) : '';
}

function record(view, item) {
  const card = node('article', null, 'card');
  card.append(node('h2', item.eventClass + ' · ' + item.state), node('p',item.summary));
  const detail = node('dl',null,'details');
  const fields = [
    ['Zone',item.zoneRef],['First trigger',item.occurredAt],['Last trigger',item.lastTriggerAt],
    ['Requested window',item.windowStart + ' — ' + item.windowEnd],
    ['Expires',item.expiresAt],['Evidence reference',item.evidenceRef]
  ];
  if (item.media) {
    const still = item.media.mime.startsWith('image/');
    fields.push([still ? 'Still image taken' : 'Actual coverage',
      still ? item.media.actualStart : item.media.actualStart + ' — ' + item.media.actualEnd]);
    if (item.state === 'ready' && item.media.mime.startsWith('video/')) {
      const missing = missingTime(item);
      if (missing) fields.push(['Missing time', missing]);
    }
  }
  for (const [label,value] of fields) {
    const row = node('div');
    row.append(node('dt',label),node('dd',value));
    detail.append(row);
  }
  card.append(detail,node('p',item.limitations.join(' '),'muted'));
  const path = '/api/incidents/' + encodeURIComponent(item.evidenceRef);
  if (['ready','failed'].includes(item.state) && !view.review.mediaAllowed) {
    card.append(node('p','Media permission is required for playback or retry.','muted'));
  } else if (item.state === 'ready') {
    mediaControls(view, item, path, card);
  } else if (item.state === 'failed') {
    const retry = node('button','Retry retention','button secondary'), message = node('p');
    message.setAttribute('role','status');
    retry.onclick = async () => {
      if (!visible(view)) return unavailable(view);
      retry.disabled = true;
      try {
        await api(path + '/retry' + view.query, {method:'POST',body:'{}',headers:view.headers,signal:view.controller.signal});
        if (visible(view)) await load();
      } catch (error) {
        if (view !== current) return;
        if ([401,403,409].includes(error.status)) return unavailable(view,error);
        message.textContent = error.message;
        retry.disabled = false;
      }
    };
    card.append(retry,message);
  }
  return card;
}

async function load() {
  hide();
  if (document.hidden || !site.value) return;
  const view = current = {site:site.value, query:'?siteRef=' + encodeURIComponent(site.value),
    controller:new AbortController(), checkedAt:-1, until:Infinity, disposers:new Set()};
  status.textContent = 'Loading retained incidents…';
  try {
    const data = await (await api('/api/incidents' + view.query, {signal:view.controller.signal})).json();
    if (!visible(view)) return;
    if (typeof data.review?.mediaAllowed !== 'boolean' || !/^[a-f0-9]{64}$/.test(data.review.revision))
      throw Error(changed);
    view.review = data.review;
    view.headers = {'x-pwce-review-revision':view.review.revision};
    if (!await verify(view) || !visible(view)) return;
    for (const item of data.incidents) list.append(record(view, item));
    status.textContent = data.incidents.length
      ? data.incidents.length + ' retained incident record(s). ' + (data.recorderConfigured ? 'Recorder adapter configured.' : 'No recorder configured.')
      : 'No incident records in this site.';
  } catch (error) {
    if (view === current) unavailable(view, error);
  }
}

$('refresh').onclick = load;
$('hide').onclick = () => hide();
site.onchange = () => hide();
for (const event of ['blur','pagehide']) window.addEventListener(event, () => hide());
document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); });

try {
  const data = await (await api('/api/sites')).json();
  for (const entry of data.sites) {
    const option = node('option', entry.name + ' (' + entry.siteRef + ')');
    option.value = entry.siteRef;
    site.append(option);
  }
  status.textContent = 'Select Refresh incidents when your display is private.';
} catch (error) {
  status.textContent = error.message;
}
