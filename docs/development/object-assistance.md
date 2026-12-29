# Optional object assistance

No configuration is read from the shell for this extension. A prepared host
may pass an `objectProfile` to `createStudioHttpServer` or
`createRecordingStudio`. Omit it to withhold every operation. Use a
distinct Agent and trusted dispatcher credential via the existing host
configuration. Without a dispatcher the selected service exposes reads only.

- Set `enabled: true` with an opaque deployment `profileRef` and the approved
  local `recipientRef`. Supply `authorize(subject)`. It must synchronously
  check current registered ownership, private audience and caller identity
  for this exact subject. Return null to withhold. Never derive a grant from
  the text of a conversation or the user-supplied reference alone.
- The decision fixes a positive `revision`, ISO `expiresAt`, and exact
  `capabilities`, `siteRefs`, `spaces`, `sources` and `selectors` arrays.
  Advance the revision on any authority change. Keep a stable, finite
  expiry. Selectors include the site and the exact allowed current query
  target, purpose and maximum age. A watch is limited to four per owner,
  sixteen per instance, and at most 64 checks before a new query.
- Only a reviewed deployment can supply the synchronous `inventory` and
  asynchronous `capture` pair. Source identity and revision must match a
  registered source. Couple acquisition to the endpoint host's physical
  resource broker. Return one owned temporary buffer and `acquiredAt`.
  Confirm device shutdown before returning. Cancellation must propagate
  through late startup, native read and teardown.
- The optional `identify` callback receives only private local input,
  purpose, source, approved recipient, an abort signal and permitted item
  IDs. Return at most eight known IDs and provider scores in [0, 1]. The
  profile requires no external disclosure or automatic identification.
  A candidate cannot establish presence, authorize an action or become
  the subject of personal memory.

The public [contract](../../contracts/object-assistance/README.md) describes
the versioned transport. The trusted local approval host binds the human
participant to the exact proposal and approval reference. The object ledger
in the same StateStore holds at most 256 private identities, 32 recent
sightings per item and 512 idempotent action records within 8 MiB. Exceeding
capacity rejects new work. It never evicts unresolved operations to make room.
An older core reader may preserve the additional field. Do not resume a
restored owner until grants, hardware, current source revisions and unresolved
attempts have been reconciled. An interrupted capture never restarts itself.

Use `node --test test/object-*.test.js` for deterministic checks on both
store backends. Device, provider, release and Human qualification remain
separate.
