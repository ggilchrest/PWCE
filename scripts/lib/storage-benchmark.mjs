import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

export const common = { siteRef: 'home.synthetic', sourceRef: 'source.synthetic', externalEntityId: 'sensor.synthetic', property: 'temperature' };
export const origin = Date.parse('2026-01-01T00:00:00.000Z');
export const catalog = ['current','history','pagination','audit','ingest','subscribers','gatewayCurrent','gatewayIngest'];
export const round = n => Math.round(n * 1000) / 1000;
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];

export function sourceAt(root) {
  const sourceRoot = process.env.PWCE_BENCH_SOURCE ? pathToFileURL(`${process.env.PWCE_BENCH_SOURCE}/`) : root;
  return path => new URL(path, sourceRoot);
}

export function dimensions() {
  const histories = (process.env.PWCE_BENCH_HISTORIES ?? '100,1000,10000').split(',').map(Number);
  const concurrencies = (process.env.PWCE_BENCH_CONCURRENCY ?? '1,8').split(',').map(Number);
  const samples = Number(process.env.PWCE_BENCH_SAMPLES ?? 24);
  const subscribers = Number(process.env.PWCE_BENCH_SUBSCRIBERS ?? 8);
  return { histories, concurrencies, samples, subscribers };
}
export function validateDimensions({ histories, concurrencies, samples, subscribers }) {
  if (![...histories, ...concurrencies, samples].every(n => Number.isSafeInteger(n) && n > 0) || !Number.isSafeInteger(subscribers) || subscribers < 0) throw new Error('invalid benchmark dimensions');
}

export async function workloadSource(source) {
  const { ingestObservation, getCurrent } = await import(source('src/domain/observation-service.js'));
  const { queryHistory } = await import(source('src/domain/query-service.js'));
  const { GatewayService } = await import(source('src/gateway/gateway-service.js'));
  const { registerSite, registerSource } = await import(source('src/domain/identity.js'));
  const { integrityValue } = await import(source('src/contract-foundation/contract-foundation.js'));
  return { ingestObservation, getCurrent, queryHistory, GatewayService, registerSite, registerSource, integrityValue };
}

export async function seedState(store, count, now, source, seedFields = {}) {
  const { registerSite, registerSource, ingestObservation, integrityValue } = source;
  await store.transaction(state => {
    registerSite(state, { siteRef: common.siteRef });
    registerSource(state, { sourceRef: common.sourceRef, siteRef: common.siteRef });
  });
  const first = await ingestObservation(store, { ...common, value: 0, eventTime: new Date(origin).toISOString(), idempotencyKey: 'seed', ...seedFields }, { now });
  const state = await store.load();
  state.observations = [];
  state.audit = [];
  state.idempotencyKeys = {};
  // Half the records share the requested stream. The other half cover 32
  // unrelated streams. This exposes both global scans and selected-stream work.
  for (let i = 0; i < count; i++) {
    const observation = structuredClone(first.observation);
    observation.recordId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    observation.eventTime = new Date(origin + i * 1000).toISOString();
    observation.payload.entityRef = i % 2 === 0 ? `${common.siteRef}::${common.externalEntityId}` : `${common.siteRef}::sensor.other${i % 32}`;
    observation.payload.value = i % 30;
    observation.integrity.value = integrityValue(observation);
    state.observations.push(observation);
    state.idempotencyKeys[`synthetic-${i}`] = observation.recordId;
    const key = `${observation.payload.entityRef}::${common.property}`;
    state.projections[key] = { ...first.projection, entityRef: observation.payload.entityRef, observationRef: observation.recordId, value: observation.payload.value, eventTime: observation.eventTime, revision: i + 1 };
    state.entities[observation.payload.entityRef] = { entityRef: observation.payload.entityRef, siteRef: common.siteRef, externalEntityId: observation.payload.entityRef.split('::')[1], revision: 1 };
    state.audit.push({ type: 'observation.accepted', recordId: observation.recordId, siteRef: common.siteRef, recordedAt: observation.recordedAt });
  }
  return state;
}

// Keep the reporter's event source and transaction return shape at its owner.
export function trackTransactions(store, observeEvents = false) {
  let pending = 0, peakQueueDepth = 0, transactionCount = 0;
  let committedEvents = 0, expectedEvents = 0;
  const eventWaiters = [], inFlight = new Set();
  const recordEvents = count => {
    committedEvents += count;
    for (const waiter of [...eventWaiters]) if (committedEvents >= waiter.goal) { eventWaiters.splice(eventWaiters.indexOf(waiter), 1); waiter.resolve(); }
  };
  // A compact transaction can omit state even for a successful write.
  // Count published events at commit time, never by assuming a particular
  // transaction result shape. JSON publishes the previous and next state.
  let removeCounter;
  if (observeEvents) {
    removeCounter = store.subscribeCommits
      ? store.subscribeCommits(commit => recordEvents(commit.events.length))
      : store.subscribe((state, _result, previous) => {
          const first = previous.audit.length;
          let appended = 0;
          for (let i = first; i < state.audit.length; i++) {
            if (state.audit[i].type === 'gateway.event') appended++;
          }
          if (appended > 0) recordEvents(appended);
        });
  }
  const transact = store.transaction.bind(store);
  store.transaction = (...args) => {
    pending++; transactionCount++; peakQueueDepth = Math.max(peakQueueDepth, pending);
    const operation = transact(...args);
    inFlight.add(operation);
    operation.then(() => {
      pending--; inFlight.delete(operation);
    }, error => {
      pending--; inFlight.delete(operation);
      for (const waiter of eventWaiters.splice(0)) waiter.reject(error);
    });
    return operation;
  };
  return {
    get peakQueueDepth() { return peakQueueDepth; },
    get transactionCount() { return transactionCount; },
    get committedEvents() { return committedEvents; },
    reset() { transactionCount = 0; peakQueueDepth = 0; },
    async drain() { do { await new Promise(setImmediate); await Promise.all([...inFlight]); } while (inFlight.size); },
    expectEvent() { return ++expectedEvents; },
    waitForEvent(goal) { return new Promise((resolve, reject) => eventWaiters.push({ goal, resolve, reject })); },
    removeCounter
  };
}

export function trackSubscribers(workload, subscribers, subscribe) {
  let delivered = 0;
  const removers = workload === 'subscribers' ? Array.from({ length: subscribers }, () => subscribe(state => { if (!Number.isInteger(state.revision)) throw new Error('invalid subscriber state'); delivered++; })) : [];
  return { get delivered() { return delivered; }, reset() { delivered = 0; }, close() { removers.forEach(remove => remove()); } };
}

export async function setupGateway(workload, store, GatewayService, now, drain) {
  if (!workload.startsWith('gateway')) return {};
  const gateway = new GatewayService({ store, clock: now });
  gateway.registerPrincipal({ principalRef: 'agent.synthetic', token: 'synthetic-benchmark-token', siteRefs: [common.siteRef] });
  const authority = gateway.issueAuthorityContext({ principalRef: 'agent.synthetic', token: 'synthetic-benchmark-token', siteRefs: [common.siteRef] });
  // Complete restoration before measurement; this also audits one read.
  await gateway.request({ ...authority, operation: 'health.get' });
  await drain();
  return { gateway, authority };
}

export function workloadExecutor({ workload, store, gateway, authority, history, now, source, tracker, audit }) {
  const { getCurrent, queryHistory, ingestObservation } = source;
  return async index => {
    if (workload === 'current') return getCurrent(store, { ...common, now });
    if (workload === 'gatewayCurrent') return gateway.request({ operation: 'context.query', mode: 'current', ...common, authorityContextRef: authority.authorityContextRef });
    if (workload === 'history') return queryHistory(store, { ...common, limit: 25 });
    if (workload === 'pagination') {
      const first = await queryHistory(store, { ...common, limit: 25 });
      return first.nextCursor ? queryHistory(store, { ...common, limit: 25, cursor: first.nextCursor }) : first;
    }
    if (workload === 'audit') return audit(state => state.audit.push({ type: 'synthetic.audit', recordedAt: now().toISOString(), index }));
    const eventGoal = gateway ? tracker.expectEvent() : 0;
    const result = await ingestObservation(store, { ...common, eventTime: new Date(origin + (history + index) * 1000).toISOString(), value: index % 30, idempotencyKey: `measured-${index}` }, { now });
    // The Gateway can have not-yet-enqueued event writes. Count committed
    // events at the reporter's existing transaction or commit observer.
    if (gateway && tracker.committedEvents < eventGoal) await tracker.waitForEvent(eventGoal);
    return result;
  };
}

export function sampleMemory() {
  const rssStart = process.memoryUsage().rss, heapStart = process.memoryUsage().heapUsed;
  let peakRss = rssStart, peakHeap = heapStart;
  const timer = setInterval(() => { const m = process.memoryUsage(); peakRss = Math.max(peakRss, m.rss); peakHeap = Math.max(peakHeap, m.heapUsed); }, 2);
  return {
    stop() { clearInterval(timer); },
    summary() {
      const memory = process.memoryUsage(); peakRss = Math.max(peakRss, memory.rss); peakHeap = Math.max(peakHeap, memory.heapUsed);
      return { rssStartBytes: rssStart, rssPeakBytes: peakRss, heapStartBytes: heapStart, heapPeakBytes: peakHeap };
    }
  };
}

export async function measureRequests(samples, concurrency, execute, drain, assertDrained) {
  const cpuStart = process.cpuUsage(), start = performance.now(), latencies = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, samples) }, async () => {
    while (next < samples) { const index = next++, at = performance.now(); await execute(index); latencies.push(performance.now() - at); }
  }));
  await drain();
  assertDrained();
  const elapsedMs = performance.now() - start, cpu = process.cpuUsage(cpuStart);
  return { elapsedMs, cpu, latencies };
}

export function summarizeRequests({ elapsedMs, cpu, latencies }, samples) {
  latencies.sort((a,b) => a-b);
  return { p50Ms: round(percentile(latencies, .5)), p95Ms: round(percentile(latencies, .95)), p99Ms: round(percentile(latencies, .99)), elapsedMs: round(elapsedMs), throughputPerSecond: round(samples * 1000 / elapsedMs), cpuUserMs: round(cpu.user / 1000), cpuSystemMs: round(cpu.system / 1000) };
}
