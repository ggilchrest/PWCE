# Home Assistant development environment

The repository includes a disposable Home Assistant container for local PWCE development.

Prepare the writable Home Assistant state directory, then start it with:

```sh
./scripts/prepare-home-assistant-dev.sh
docker compose -f docker-compose.dev.yml up -d
```

Open [http://127.0.0.1:8123](http://127.0.0.1:8123) and complete Home Assistant's first-run onboarding. Create a Long-Lived Access Token in the Home Assistant profile, then place it in your local secret mechanism. Do not commit the token or put it in this repository.

For a local shell-only smoke test, resolve the configured reference with:

```sh
export PWCE_HA_TOKEN_HOME_ONE='your-token-value'
```

PWCE uses the reference `env://PWCE_HA_TOKEN_HOME_ONE`; the token value is read at runtime and is not persisted in PWCE state.

The container stores all mutable Home Assistant state under `.dev/home-assistant/`, which is ignored by Git. The tracked seed configuration is copied there only when the file does not already exist. The `demo` integration supplies deterministic development entities without connecting to household devices.

To run a second isolated Home Assistant site for multi-site development, prepare and start the opt-in Compose profile:

```sh
./scripts/prepare-home-assistant-dev.sh --multi-site
docker compose -f docker-compose.dev.yml --profile multi-site up -d
```

The second site is available at [http://127.0.0.1:8124](http://127.0.0.1:8124) and keeps its state under `.dev/home-assistant-two/`. Complete its onboarding separately and use `PWCE_HA_URL_HOME_TWO` with `PWCE_HA_TOKEN_HOME_TWO` when binding it to PWCE. The default command still starts only Home One.

Check status with:

```sh
docker compose -f docker-compose.dev.yml ps
curl http://127.0.0.1:8123/api/
```

Create an integrity-checked PWCE state backup with:

```sh
node scripts/pwce-state-backup.mjs
```

Restore a verified backup into the configured PWCE state path with:

```sh
node scripts/pwce-state-backup.mjs --restore path/to/backup.json
```

Restore only after stopping PWCE. A tampered backup is rejected before the state file is changed.

The API call will return `401` until a bearer token is supplied. That is expected. PWCE's adapter boundary uses the same token for REST and `/api/websocket` authentication.

When the PWCE Studio server is running with `PWCE_GATEWAY_TOKEN`, exercise the separate fixture Agent process with:

```sh
PWCE_GATEWAY_TOKEN='your-gateway-token' node scripts/pwce-fixture-agent.mjs 'What is the light state?'
```

The fixture Agent uses only the versioned gateway HTTP contract and has no Home Assistant credentials or effect authority.

Run the PWCE light smoke check in read-only mode:

```sh
node scripts/pwce-live-light-smoke.mjs
```

The script only changes Home Assistant when explicitly run with `--execute`; it sets `light.kitchen_lights` to 40%, verifies the observed state, and restores the original brightness.

Stop and remove the container with:

```sh
docker compose -f docker-compose.dev.yml down
```

The ignored `.dev/home-assistant/` directory is retained so onboarding and local state survive a normal stop. Remove it manually when you intentionally want a clean Home Assistant instance.

## Selected observations and source lifetimes

Studio can read up to 128 explicitly configured entity bindings. Supply a JSON array in
`PWCE_STUDIO_BINDINGS` outside version control. Each configured Home Assistant source
needs at least one binding. One entity can supply one named state property per site.
Without this array, the existing `PWCE_STUDIO_ENTITY` (default `light.kitchen_lights`)
is used with property `state` on each configured site. Unselected live events are ignored.
Additional sites remain read-only.

Example for a disposable fixture

```json
[{"siteRef":"home.one","sourceRef":"ha.home.one","externalEntityId":"person.fixture","property":"state"}]
```

Set `PWCE_HA_FRESHNESS_RULES` to a JSON array of the same exact identity fields plus
a positive integer `freshnessMs` (at most 86400000). For example, the test fixture uses

```json
[{"siteRef":"home.one","sourceRef":"ha.home.one","externalEntityId":"person.fixture","property":"state","freshnessMs":30000}]
```

The fixture duration is not a default. A rule declares how long the source can support
a reading. It never grants access or identifies a person. A general home or device state
is insufficient for room routing. Use only an approved, person-specific projection with
a separately reviewed mapping. Missing rules leave freshness unknown. Duplicate keys,
wildcards and inconsistent site ownership invalidate the configuration. Apply a policy
change by restarting the source. New observations retain the original event time and the
new rule revision. Older observations stay historical. A live connection becomes ready
only after a matching update subscription and the required state refresh.
