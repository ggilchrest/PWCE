// SPDX-License-Identifier: Apache-2.0

/** Select truthful coverage from ordered, lease-validated frame metadata.
 * The device host owns byte acquisition, stop confirmation and the actual lease.
 * A still is one measured instant. Clips may never bridge a missing interval.
 */
export function selectIncidentFrames({
  frames, start, end, now, bufferSeconds, preRollSeconds = 30, maximumBytes,
  maximumFrameGapMs, clip = false
}) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start ||
      end - start > 900000 || end > now + 500) {
    throw Object.assign(new RangeError('Invalid incident evidence window'), { code: 'RECORDER_WINDOW_INVALID' });
  }
  const eventAt = Math.min(end, start + preRollSeconds * 1000);
  const matching = frames.filter(({ capturedAt, bytes }) =>
    capturedAt >= start && capturedAt <= end && capturedAt >= now - bufferSeconds * 1000 &&
    (clip || bytes.length <= maximumBytes));
  if (!clip) {
    let best;
    for (const frame of matching) {
      if (!best || Math.abs(frame.capturedAt - eventAt) < Math.abs(best.capturedAt - eventAt)) best = frame;
    }
    return best ? [best] : [];
  }

  let result = [];
  let span = [];
  let bestDistance = Infinity;
  function finishSpan() {
    if (span.length < 2) return;
    const distance = Math.max(span[0].capturedAt - eventAt, eventAt - span.at(-1).capturedAt, 0);
    if (distance < bestDistance || (distance === bestDistance && span.length > result.length)) {
      bestDistance = distance;
      result = span;
    }
  }
  for (const frame of matching) {
    if (span.length && frame.capturedAt - span.at(-1).capturedAt > maximumFrameGapMs) {
      finishSpan();
      span = [];
    }
    span.push(frame);
  }
  finishSpan();
  return result;
}
