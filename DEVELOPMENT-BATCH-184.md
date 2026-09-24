# Development Batch 184 — Qualified urgent-condition producer

Status: `verified` for the optional producer lifecycle and authenticated public transport. Consumer policy, actual source qualification and Human acceptance remain separate.

The additive `pwce-urgent-conditions.v1@1.0.0` profile provides complete scoped snapshots, bounded durable changes and exact-revision consumer receipts. A host-owned source binding fixes source, World/site/zone, event classes, severity ceiling and evidence basis. No Gateway ingress or source-enrollment operation exists. The optional service defaults to unavailable and enables no source or delivery.

PWCE assigns stable condition identity and monotonically increasing revisions. Exact retransmissions deduplicate; changed duplicates, stale source revisions and terminal reopening fail. Open conditions age and expire explicitly. Missing or changed original source bindings expire the condition as unavailable. Historical superseded changes remain stale or expired. Missing or future cursors require a full scoped snapshot; oversized snapshots fail instead of truncating. Acknowledgment is a scoped consumer receipt, not Human acknowledgment, condition resolution or permission for an effect. Lifecycle, cursors, deduplication and receipts survive disk-store restart.

Producer baseline: `2a61b810128b47ddebf2fe9fa6e2c8d90860fef8`; the enclosing commit contains this implementation. Canonical PWCE owner: `14e48b6fba1d0155533893baf2924c8e56f74483`, Personal V1 Section14.1, PV1-REQ-032 and PV1-ACC-016–020. This implements the producer side of XG-025 under the adopted v0.1 directive and OD-009/XR-009; it does not revive deferred Assistant work.

The new `pwce-urgent-conditions.bundle.v1@1.0.0` digest is `f472b81627d2b1dd5e56e50ce8a59ffdb68a04bb46a3a6e361378a88e91c00d5`. `contracts/urgent-conditions/schema.json` is the single schema source; profile and schema generate the checked-in manifest/runtime boundary. Existing core, dispatch, capabilities, admission, invocation, recovery and incident contract files are unchanged. Ordinary invalidation events cannot create urgent conditions, and this lifecycle does not publish condition data into the invalidation stream.

## Verification

- `npm test`: 350/350 pass, zero skipped, 1202.5 ms on Node24.14.1.
- `node --test test/urgent-conditions.test.js`: 15/15 pass. Includes strict schema/contract generation, lifecycle qualification, deduplication, stale/future/untrusted source input, expiry, bounded replay/resync, scoped acknowledgments, restart/source revocation, concurrent duplicates, capacity, HTTP authentication/current identity, corrupt custody, late authority/World changes and separate-process producer verification.
- `node scripts/generate-urgent-condition-contracts.mjs`: byte-identical generated bundle.
- `npm run validate`: 13 foundation vectors and three manifest checks pass.
- `node scripts/generate-gateway-bundle.mjs`: original core digest `32c555ba675b61b4c1ec82245e314a8f6ca537484defbeb48b9fe1b6bdf4e2e2` and generated client remain byte-identical.
- 49 user-documentation pages checked for local links and anchors; changed pages use shared CSS. Manual, QA script, feature map and linked release note updated. No Studio UI or screenshot changed.
- `git diff --check`: pass.

The initial strict-schema import identified missing local property declarations in conditional schema branches. These were corrected in the producer source before verification; no weakened validator mode was used.

`node scripts/urgent-condition-fixture-server.mjs` starts a disposable loopback producer for consumer verification. Its startup line identifies synthetic credentials and scope. Lifecycle inputs enter only through its child-process stdin; consumers read and acknowledge over the public authenticated contract. It uses no saved candidate state, real source, model or target and shuts down after two minutes or an explicit stop.

No saved service, source enrollment, capture, notification, provider selection, personal data, external exposure or Human acceptance changed. Existing dirty PV1-T5 checklist work is preserved and excluded from this commit. Source allowlists, real-source evidence, Assistant privacy/interruption/quiet-hours policy, remote delivery and Human usefulness remain their owning follow-up gates.
