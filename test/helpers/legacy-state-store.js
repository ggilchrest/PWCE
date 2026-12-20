import { StateStore } from "../../src/runtime/state-store.js";

// Keep the old version-one fixture shape (studioAuth was absent).
export function legacyStateStore() {
  return new StateStore({ state: { schemaVersion: 1, worldRef: "world.personal.v1", revision: 0, sites: {}, sources: {}, entities: {}, observations: [], idempotencyKeys: {}, projections: {}, actions: {}, approvals: {}, audit: [] } });
}
