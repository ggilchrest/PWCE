// Internal storage boundary. Legacy stores remain useful for compatibility and
// offline JSON recovery; application consumers never receive owned state.
export function readState(store, fields, keys = {}, materialDigest = false) {
  return store.read ? store.read({ fields, keys, materialDigest }) : store.load();
}

export function writeState(store, mutator) {
  return store.transaction(mutator, { returnState: false });
}
