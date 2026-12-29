import { writeState } from './storage-operations.js';
import { registerSite, registerSource } from "../domain/identity.js";

export async function ensureRegistration(store, { siteRef, sourceRef, configurationVersion }) {
  await writeState(store, (state) => {
    if (!state.sites[siteRef]) registerSite(state, { siteRef, name: siteRef, adapterKind: "home_assistant" });
    if (!state.sources[sourceRef]) registerSource(state, { sourceRef, siteRef, name: sourceRef, sourceKind: "home_assistant" });
    const source = state.sources[sourceRef];
    if (source.siteRef !== siteRef || source.sourceKind !== "home_assistant") throw Error("Source binding mismatch");
    if (configurationVersion && source.configurationVersion !== configurationVersion) {
      source.configurationVersion = configurationVersion;
      source.revision += 1;
    }
  });
}
