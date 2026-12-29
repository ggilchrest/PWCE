# Urgent source commissioning

The deployment owns source selection. Leave `conditionSource` absent or explicitly disabled to preserve an unconfigured Gateway. No model, HTTP route, event frame or command-line default can enable ingress. No live binding was selected during qualification.

Supply `conditionSource` to `createStudioHttpServer` or `createRecordingStudio` when composing the host. Supply the function in memory. The following example is a new synthetic fixture with no real incident, hardware or external service.

```js
let testSource
const conditionSource = {
  bindings: [{
    bindingRef: "test.rule", sourceRef: "test.source", worldRef: "world.personal.v1",
    siteRef: "home.one", zoneRef: "test.zone", enabled: true,
    eventClasses: ["fixture.probe"], basis: "synthetic", maximumSeverity: "critical",
    maximumInputAgeMs: 10000, maximumFreshnessMs: 30000
  }],
  async connect(input) {
    testSource = input
    return { async close() { testSource = undefined } }
  }
}
```

The host validates all bindings, the selected sites, World, Gateway and recovered store before calling `connect`. The connector owns its upstream resource and must stop accepting data when `input.signal` aborts. It must return a `close()` method that drains its own work. On a startup exception it must release partially acquired resources. Await `studio.close()` before closing any caller-owned store. The Gateway and connector share the one effective PWCE store.

1. Call `await input.setOnline(bindingRef, true)` only after the selected upstream source is ready. Pass no unreviewed selectors.
2. Supply `input.emit(bindingRef, event)` with a qualified event matching the public urgent-condition ingress shape. Honor the reviewed source limits. Within the source, World, site and zone, accepted source revisions increase across occurrence keys. Retransmission requires the exact same event identity and bytes after canonicalization. A later occurrence needs a new condition key. Preserve the source timestamp across retry.
3. Immediately call `setOnline(bindingRef, false)` on a drop and await completion. Disconnection withdraws the source from queued work. It also marks open readings unavailable. Reconnection alone cannot refresh them. Startup repeats this withdrawal on recovered open records. A new accepted observation can establish fresh evidence.
4. An authenticated user can inspect the selected site's urgent status with `/api/health`. A refused connector reports unavailable. Missing configuration retains the existing `conditions_not_configured` refusal. Use smaller source or zone selectors when a complete initial snapshot would exceed 100 conditions. Never send earlier pages while waiting for a complete view.
5. At 256 retained conditions or 5,000 retained events, stop accepting new entries that need that capacity. Resolve or expire records according to actual evidence. Do not infer resolution from a dropped connection. An ordered connector can call `checkpoint(bindingRef,{throughSourceRevision,proofRef})` only after storing the upstream replay boundary durably. The host stores a digest of the evidence reference, checks the observed high-water mark and discards only a prefix of change history. Old cursors must resynchronize silently. Terminal identities, previously used event IDs and existing technical receipts stay in custody. A connector that lacks this proof must accept the capacity refusal.
6. First compaction upgrades the internal condition record from v1 to v2. A v1 reader must refuse a v2 record. Older Gateway clients still use the unchanged v1 wire profile. A rollback must preserve current high-water marks and terminal identities using a v2-capable reader. Never restore an old copy over acknowledged state. The retained identity and event indexes each stop at 65,536 entries. The receipt limit remains 5,000. There is no automatic pruning past these safeguards.

For isolated verification run `node --test test/urgent-source.test.js test/urgent-conditions.test.js`. Run `node scripts/check-urgent-studio-browser.mjs` with the local Playwright module and Chrome installed. These checks do not establish human acknowledgment, delivery to a real destination or operational reliability of a sensor.
