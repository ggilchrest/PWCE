# Current incident review

An optional read-only companion to the unchanged incident evidence v1 bundle.
Validate the dependency and both bundles before relying on a status result.
Fetch the default list through the original audited operation. Compare its
ordered incident array as described in `profile.json`. A review check carries
the original authority context. A new authority or digest starts a new view.

Use a short local monotonic deadline beginning before the request. Stop the
viewer on timeout, identity change, unavailable service, changed digest or
loss of permission. Only explicit list and media operations may return content.
Every disclosure still requires the original current authorization and audit.
The successful continuity check supplies no content and avoids a repeated
admission record. Denied attempts use the existing redacted audit.

Run `node scripts/generate-incident-review.mjs` to verify the public artifacts
and `node --test test/incident-{review-contract,access-audit}.test.js` for
positive, denial, expiry and stale-context coverage.
