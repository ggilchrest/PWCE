# Qualified urgent conditions 1.0.0

This optional Agent Gateway extension is separate from the existing invalidation stream and incident media contract. `schema.json` is the single producer schema; its `$defs` own requests, responses, condition records, host input and acknowledgments. `profile.json` owns transport bounds and lifecycle semantics. Generate the checked-in manifest and runtime boundary with:

```sh
node scripts/generate-urgent-condition-contracts.mjs --write
node scripts/generate-urgent-condition-contracts.mjs
node --test test/urgent-conditions.test.js
```

`GET /gateway/v1/conditions/bundle` requires Agent bearer authentication. `POST /gateway/v1/conditions` additionally requires the exact `X-PWCE-Condition-Contract` digest, current authority context, full identity/site/World scope and a deadline at most 30 seconds away. Its only operations are `snapshot`, `changes` and `acknowledge`. The optional host binding defaults to unavailable; no source, sensor, camera or delivery is enabled by these routes.

An explicitly configured host calls `ConditionService.ingest(bindingRef, input)` for an already qualified source. It must not expose that method to Agent input. The binding fixes source/World/site/zone/event classes, evidence basis and maximum severity. Payloads cannot supply source authority, scope or condition revisions. Persistent state is committed through the existing atomic StateStore, including condition lifecycle, ordered cursors, duplicate suppression and scoped receipts.

Changes may repeat a condition identity with successive revisions. Superseded rows are stale or expired. Snapshots return one latest revision per identity; a snapshot over100 records fails rather than truncates. A missing or future cursor requires resynchronization. Acknowledgment confirms an authenticated consumer received the exact current revision. It is not Human acknowledgment, resolution, successful delivery or permission for an effect.

For an isolated producer process, start `node scripts/urgent-condition-fixture-server.mjs`. The first stdout line supplies the loopback URL, synthetic bearer, scope and digest. Obtain authority over HTTP. JSON lines on the child process's stdin can request `open`, `update`, `resolve`, `advance` (with `milliseconds`) and `stop`. Optional `input` overrides test invalid or qualified inputs; the configured source always has a synthetic evidence basis. There is no HTTP ingress route. The child stops after two minutes and never loads saved candidate state or contacts a provider.

Provider selection, real-source enrollment/qualification, interruption/quiet-hours policy, recording, remote notification and Human acceptance remain separate. Existing contract artifacts are unchanged.
