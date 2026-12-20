import { performance } from 'node:perf_hooks';

// Arm before work and flush after its timed window: synchronous calls and
// microtasks must not turn an unsampled histogram into a false zero.
export function startEventLoopProbe({ intervalMs = 1 } = {}) {
  let samples = 0, maxMs = 0, expected = performance.now() + intervalMs;
  const timer = setInterval(() => {
    const at = performance.now();
    maxMs = Math.max(maxMs, at - expected, 0); samples++;
    expected = at + intervalMs;
  }, intervalMs);
  const stop = () => { clearInterval(timer); return { samples, maxMs: samples ? maxMs : null }; };
  return { stop, async finish() { await new Promise(resolve => setTimeout(resolve, intervalMs)); return stop(); } };
}
