# Development Batch 185 — Durable incident access audit

Status: `verified` for producer software and isolated authenticated HTTP. Actual source usefulness, deployment security and Human acceptance remain separate.

Incident metadata/media reads previously bypassed the durable Gateway request audit. Both the optional Agent Gateway incident routes and first-party Studio review now persist an allowlisted access receipt before disclosure; Studio retention retry persists it before mutation. Current authority, media grants, request deadline (Gateway) and evidence expiry are checked again after the asynchronous write. If receipt persistence fails, evidence and retry effects are withheld with `incident_audit_unavailable`.

Receipts contain a generated correlation reference, transport/operation, a validated opaque incident reference, hashed authenticated identity/scope, a bounded outcome/reason and time. They exclude credentials, authority context secrets, arbitrary request fields, raw identity strings, private prose, filesystem paths and media. `admitted` is permission to attempt access, not transport completion, viewing, playback, Human acknowledgment or resolution. Later revocation or expiry appends a correlated `denied` receipt and releases no evidence. Existing StateStore durability and recovery are reused; no new custody system, endpoint or wire field is introduced.

Producer baseline: `5e07be606d487be1d1082d4182a544ec7a8b529f`; the enclosing commit contains this implementation. Canonical owner: `e0b2de9e3c03995cc99c755ecb4846c348869b93`, Personal V1 Sections 8.1/15 under existing PV1-REQ-003/007/024 and the adopted incident access-audit directive. Existing requirements, acceptance predicates and tier gates are unchanged.

## Verification

- `npm test`: 362/362 pass, zero skipped; final run 1869.92 ms on Node24.14.1. Includes 12 new incident-access tests through actual loopback Gateway/Studio HTTP and ephemeral synthetic custody.
- New regressions prove receipt persistence before headers or media reads; metadata/get/media admission and restart; current scope, credential and malformed-request denial; revocation/logout and media-grant withdrawal during persistence; evidence expiry during persistence; actual filesystem-write failure withholding metadata/media and retry mutation; recovery after writable storage returns; and strict audit privacy.
- `npm run validate`: all 13 foundation vectors and three manifest checks pass.
- Incident, urgent-condition and core Gateway generation remain byte-identical. Digests respectively: `04a53ca17bcfa9b37d6863c0612675cb590ea48e1c5b2228b498a716cb54cfc4`, `f472b81627d2b1dd5e56e50ce8a59ffdb68a04bb46a3a6e361378a88e91c00d5`, `32c555ba675b61b4c1ec82245e314a8f6ca537484defbeb48b9fe1b6bdf4e2e2`.
- All 50 user-documentation pages checked for local links, anchors and referenced media. Updated QA/manual/release use shared CSS. No control or layout changed; existing screenshots remain accurate.
- `git diff --check`: pass. Independent root review found no boundary blocker.

The retained operator-local `full-producer-test.log` has SHA-256 `4809ef9f4d3f982b8b69b7da540436a13c77c3ae6aad8865ce476020f7a460c7`; its exact six-file `source-inputs.json` manifest has SHA-256 `1ca528473789799fe4a418b5a1e83872fcf54aabb5577d5f55b41667e205fe3e`. These are source-test measurements, not production or performance qualification.

The contract pin and consumer implementation remain compatible without regeneration. Composition must record the new producer revision in its candidate pair and verify its existing authenticated replay after promotion. Earlier cross-process or selected-provider receipts retain their original measured revision/input manifest; they are not relabeled as this revision. No live source, camera, notification, provider/model, saved candidate state, external exposure or Human acceptance changed. Existing dirty checklist work and private metadata are excluded from these scoped local commits; nothing is pushed.
