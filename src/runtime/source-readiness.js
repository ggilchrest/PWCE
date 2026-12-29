// The store keeps the evidence across restarts, never a live lease. Only the
// running source owner can validate a projection from its current connection.
const leases = new WeakMap();

export function bindSource(store, sourceRef) {
  let sources = leases.get(store);
  if (!sources) leases.set(store, sources = new Map());
  const entry = { generation: null };
  sources.set(sourceRef, entry);
  return generation => {
    if (sources.get(sourceRef) === entry) entry.generation = generation;
  };
}

export function sourceCurrent(store, projection) {
  const lease = leases.get(store)?.get(projection.sourceRef);
  // A selected location or device inventory requires a live source even
  // when generic ingestion or an older export supplied no lease marker.
  if (projection.property === 'device.topology' &&
      projection.value?.profileId === 'pwce-device-topology.v1' && !projection.sourceGeneration) return false;
  if (projection.property === 'person.currentLocation' &&
      projection.value?.profileId === 'pwce-person-location.v1' && !projection.sourceGeneration) return false;
  if (!lease) return projection.sourceGeneration === undefined;
  return lease.generation !== null && lease.generation === projection.sourceGeneration;
}
