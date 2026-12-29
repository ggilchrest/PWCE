# Connected device and location sources

Supply `projectionSources` to the trusted local `createStudioHttpServer` or `createRecordingStudio` constructor. Leave it absent or set `enabled: false` to keep source reporting unavailable. The configuration selects registered sources. It does not open hardware or infer a person's identity.

Register the World, site and distinct sources with the owning deployment first. The site must be enabled and among the Studio service’s sites. The production source kinds are `device_topology` and `person_location`. A fixture source is for isolated tests. The example uses synthetic references.

```js
const projectionSources = {
  enabled: true,
  worldRef: "world.personal.v1",
  bindings: [
    {
      kind: "deviceTopology", siteRef: "home.one", sourceRef: "room.inventory",
      externalEntityId: "room.devices", maxAgeMs: 20000,
      resources: [
        { nodeRef: "desk", resourceRef: "input", kind: "microphone" },
        { nodeRef: "desk", resourceRef: "output", kind: "speaker" }
      ]
    },
    {
      kind: "personLocation", siteRef: "home.one", sourceRef: "location.current",
      externalEntityId: "subject.fixture", maxAgeMs: 12000, spaces: ["shop", "hall"]
    }
  ]
}
```

After the local listener starts, an approved connector calls `studio.projectionSources.open(sourceRef, {signal})` once per source. Await each `report` before sending the next. Call `close()` or abort the connection signal immediately on loss of the source, permission or coverage. Open a fresh handle and obtain new evidence before relying on that source again. The Studio owner drains pending work on shutdown.

Send device inventory with `revision`, `observedAt` and `nodes`. Each node contains `nodeRef` and `resources`. Each resource has its registered `resourceRef`, `kind` and a `status` of `ready` or `unavailable`. Keep the observation time and revision increasing. Report only the configured physical identities. The host separately maps them to local devices, checks the route, arbitrates each resource and enforces consent.

A location report carries the original `eventTime`, `freshnessMs` and qualified `state`. Include a permitted `spaceRef` for a qualified result. Only send `confidence` when the association probability is known. Read the published [location contract](../../contracts/person-location/profile.json) and [device inventory contract](../../contracts/device-topology/profile.json) for exact limits and identity rules.

The reporting handles are local to the trusted process. The connected Assistant sees only an authorized, versioned result through the existing Gateway. It cannot use this port to start a sensor or gain control. Check the configured source, room mapping and current permission if a result is withheld. Keep manual handoff or text available independently.

Run `node --test test/projection-inputs.test.js test/device-topology.test.js test/person-location.test.js` with no real sources. The connected software trials also exercise Studio startup, withdrawal and restart through the product runner.
