# Development batch187 — recording policy lifecycle and zone quotas

Status: `verified` for isolated source/package behavior; integrated beta remains `inProgress`. Source `a8ba2ba2085dec79f571029653387706dc48a606`, specification `c5c0689a48022782e94144a78aeacecf677097a5`, compatible tested composition `8b959728b10642d633132f34b2b64114cef08ef5`.

Validated local policy snapshots and subscriptions connect permission/source changes to recorder hosts without adding a public activation API. Incident enrollment follows durable policy; withdrawal or changes cancel pending evidence. Persisted internal policy markers prevent stale restart/retry. Site-qualified zone quotas enforce aggregate storage limits and retain cross-site isolation. Existing retained evidence remains subject to original expiry and current quotas. Recovery validates the marker while public incident responses remain unchanged.

380 source tests pass (2969.632292ms);380 exact extracted tests pass (3484.512833ms), no skips.66 composition/device/integration tests pass in source and extracted archives. Offline installation,13 foundation vectors/3 manifest checks,78 documentation links and desktop/mobile document review pass. Initial recovery-marker validation regression and archive harness omissions were repaired; logs retained operator-local.

No live camera/microphone, external delivery, installed candidate promotion, continuous clip coverage, automatic physical audience detection or Human acceptance. All prior broader criteria remain open where unmet. Manual/QA/release pages cover the changed behavior. Next: prepared successor connection with capture disabled, then audience-source integration.
