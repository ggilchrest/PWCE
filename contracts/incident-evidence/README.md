# Incident evidence v1

This additive, read-only Agent Gateway extension exposes PWCE-owned retained evidence. Generate the manifest and server schemas with `node scripts/generate-incident-contracts.mjs --write`; check exact bytes without `--write`. Consumers must pin the manifest and artifact digests and validate the closed response schema.

A host explicitly supplies an `IncidentService`, enrolled zones, recorder adapter, custody directory outside Git and byte quota to `createStudioHttpServer` or `createGatewayHttpBinding`. `incidentMediaPrincipals` grants review separately from recording authority. No environment default enrolls a zone or activates a camera. The recorder implements `retain({idempotencyKey,siteRef,zoneRef,from,to,maximumBytes,signal})` and returns bounded media bytes, MIME and actual coverage. It must honor cancellation and reuse the opaque idempotency key. A trigger comes from a trusted, already-configured observation adapter; there is no browser or model-reachable capture endpoint.

Default windows and expiry are in `profile.json`. Coalescing respects segment bounds; event identity conflicts are rejected. Custody uses an exclusive writer, atomic metadata, bounded retries, byte digests, restart recovery, TTL and quota eviction. Pending, failed and expired records remain visible. A revoked zone is not retried. Media never belongs in model prompts, personal memory or traces.

The Studio route `/incidents.html` requires configured local authentication and current site scope. Gateway reads additionally bind current authority context, World, Assistant, endpoint, participants, audience and deadline. Live recording and away notification acceptance require deployment configuration and independent evidence. Replay is software verification only.
