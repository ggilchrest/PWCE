# PWCE indexed storage and recovery

New Studio runtimes use SQLite by default. Existing Gateway bundles, Studio routes, and consumer schemas remain compatible.

## Local Studio storage profile 1.0.0

Use one authoritative SQLite schema 1 database on a supported private local volume. The local reference workload covers up to 10,000 observations, eight callers, eight compact subscribers and one writer. Keep WAL, FULL synchronization, a 1000-page automatic checkpoint and the bounded queue of 256 outstanding writes. Overflow returns `state_writer_busy` with HTTP status 503 before a draft starts. Reconcile an outstanding effect by its existing identity. Never initiate another target call because of a busy response. A separate process cannot become a second writer. The explicit JSON compatibility adapter remains available for stopped-writer conversion and isolated testing.

[Read the comparison and reproduction commands](storage-characterization-2026-12-23.md). No deployment latency, capacity or recovery target is assigned. This selection leaves the wider production database decision open. Do not introduce a second authoritative store to address a measurement in isolation.

## Runtime and compatibility

- PWCE requires Node 22.13 or newer. The built-in SQLite driver loads when PWCE constructs a SQLite store. See the [Node SQLite documentation](https://nodejs.org/api/sqlite.html).
- `createStudioHttpServer` defaults to `.dev/pwce/state.sqlite`. With an existing `.dev/pwce/state.json`, Studio asks for offline migration and explicit path selection. Naming the default SQLite path before that database exists does not bypass the guard. After migration, select the converted database with `PWCE_STATE_PATH`. Studio does not silently convert the old file or start from empty state.
- For Studio, blank settings are treated as unset. The supported `PWCE_STORAGE_BACKEND` names are `sqlite` and `json`. JSON requires an explicit `PWCE_STATE_PATH`. Use these settings to open the result of a checked rollback. Studio cannot write an old JSON source marked as migrated.
- In Studio's default storage directory, `state.sqlite` is reserved for SQLite and `state.json` for JSON. This includes paths that resolve to those destinations. If only the default SQLite database exists, Studio requires offline rollback before opening the missing default JSON destination. Explicit stores elsewhere do not have these filename restrictions.
- Studio refuses a custom hard link to the legacy `state.json` file. Saving replaces the original directory entry, so a restart through the hard link could read an older snapshot. Stop Studio, verify the intended state, and set `PWCE_STATE_PATH` to the original JSON path or a verified independent copy.
- `StateStore` remains a legacy JSON compatibility/fixture adapter; `{backend:'sqlite'}` constructs `SQLiteStateStore`. Injected stores are authoritative and are not silently changed. Composition hosts must select the intended backend during coordinated adoption.
- `load()`, full-state `transaction()` results and full-state `subscribe()` remain slow compatibility/backup operations. Runtime hot paths use `readState`, `writeState`, indexed record/history operations, and `subscribeCommits`.

## Storage and transaction boundaries

SQLite has an application identity and versioned `user_version=1`. Tables separately store sites, sources, entities, observations, idempotency keys, projections, actions, approvals, audit and durable events. Metadata retains schema/world/revision, Studio authentication and extension fields. Records retain their JSON field order and original contents. Identity, site, entity/property/time, acceptance position, action request, approval request and event sequence indexes support bounded reads.

One serialized writer owns a database. A `custody_owner` row is claimed under `BEGIN IMMEDIATE`; another live process/store is rejected. A dead PID may be replaced only after the OS reports that it no longer exists, inside SQLite's atomic claim. PID reuse or an inaccessible live PID fails closed. SQLite handles recovery of interrupted SQL transactions; no separate stale filesystem-lock deletion race is involved. Read-only backup connections do not claim the writer and use an SQL read transaction for a consistent full snapshot.

Observation input is detached before queueing, so caller mutation cannot change the accepted fingerprint or integrity. A private transaction draft reads rows lazily, parses detached records, and records only changed rows. Nested mutations and escaped draft records cannot alter committed JSON. Mutators finish before `BEGIN IMMEDIATE`, so network/precondition awaits never hold an SQL write transaction. The bounded writer queue defaults to 256 pending/running operations; overload rejects with `state_writer_busy`/503. `maxPending` is configurable internally.

The synchronous commit writes related state, audit and durable events together using WAL and `synchronous=FULL`. It rolls back all staged rows on any SQL or synchronous commit-hook failure. If rollback cannot be confirmed, the instance refuses further reads and writes until closed and reopened, preventing stale fingerprint caches or uncertain acceptance from being disclosed. Revision and event sequence exhaustion fail before acceptance. Only after successful COMMIT are fingerprint caches updated and independently detached notifications delivered. Listener failures cannot undo acceptance. Constructor `beforeCommit`/`afterCommit` hooks support synthetic fault injection and diagnostics; they are synchronous and never part of an HTTP input.

The Gateway uses compact commits without full before/after snapshots. Source degradation, observation invalidation and action updates are generated within their domain transaction. Principal/capability changes use explicit durable-event transactions; those changes are awaited before dependent disclosure. Failure closes affected streams and fails dependent requests rather than publishing an uncommitted notice. Restoration merges notifications committed during initialization instead of discarding them. Replay retains exact event identity/cursor and existing retention/resynchronization behavior.

Physical actions keep the original boundary: admission, `started`/attempt and relevant checks are committed before target contact. Target waits occur outside SQL transactions. A recovered `started` or uncertain action cannot authorize another automatic invocation. Current authority, grant, snapshot, deadline, target and approval checks remain at dispatch. Studio also rechecks sign-in after awaited reads and inside queued approval/action writes.

## Fingerprints and query compatibility

History hashes use the same ordered record fields and JSON serialization as the original implementation. Equal timestamps retain acceptance order. The cursor retains its version/key/offset/hash encoding and invalidates when the selected stream changes, including evidence outside a requested time window. Audit-only and unrelated-stream changes do not invalidate it. Historical conflict selection remains independent of page offset.

Current material hashes retain the exact old JSON bytes. A cached SHA prefix can extend acceptance-ordered observations without rehashing earlier history while sites/sources/entities stay unchanged. Projection suffixes are refreshed. Site, source or entity changes invalidate that prefix. Per-stream history digests use stored fingerprint projections and extend chronological appends; late evidence rebuilds the selected stream. The cache is bounded to 1,024 streams. Cache state is derived, never authoritative, and is safely rebuilt after restart.

## Offline JSON import


Offline import and rollback were verified on Ubuntu. The importer requires file and directory durability checks before publishing. A native Windows qualification run returned EPERM while syncing before destination publication. Keep that refusal in place and use a filesystem and runtime that provide the required durability for conversion.

To keep using an existing, unmigrated JSON store on Windows, explicitly select it without running the importer. In PowerShell, for the existing default legacy file:

```powershell
$env:PWCE_STORAGE_BACKEND = 'json'
$env:PWCE_STATE_PATH = (Resolve-Path '.dev/pwce/state.json').Path
npm run dev
```

A source already marked as migrated remains ineligible. Use the converted SQLite path or the output of a verified offline rollback in that case.

Stop all old writers first. `--offline` is an explicit assertion of that prerequisite; old released binaries cannot honor newly added fence markers. Never point this utility at a running or production file during qualification.

```sh
node scripts/migrate-state.mjs import /isolated/old/state.json /isolated/new/state.sqlite --offline
```

The source must be a regular file and the destination must be separate. SQLite runtime files must be regular files with one link; alias paths are refused to preserve single-writer custody. Versions 0/absent migrate through the existing version-1 state migration; unknown versions fail. Validation covers observation integrity/identity, idempotency links, projection evidence links, action/approval identity, attempts and event sequences. Existing conflicting destinations are never overwritten.

A separate SQLite control database serializes the offline job. The current runtime cannot use either side during publication. The utility records the source file identity, saves an exclusive mode-0600 backup of the original JSON, verifies its contents, and stages the new database privately on the destination volume. It requires SQLite integrity and a canonical digest of the complete World, including extension fields. The checkpointed stage, receipt and parent directories are synchronized before a non-overwriting link publishes the database. The old file is retained and marked migrated. Never remove these markers manually.

Resume with the same source and destination. The retained job checks the recorded file identities, backup bytes and publication state. It retires a staged alias only when both names still identify the same verified database and there are exactly two links. The unchanged completed job reports `alreadyComplete`. It refuses a substituted destination even if all logical records match. A historical completed receipt can still be inspected. An unverified older interrupted job requires its original operator recovery procedure. Keep the stopped original and backups intact while reviewing a conflict.

## Rollback and backups

After any post-cutover commit, rollback exports the CURRENT acknowledged state into a new JSON destination. It does not restore the pre-cutover backup:

```sh
node scripts/migrate-state.mjs rollback /isolated/new/state.sqlite /isolated/rollback/current.json --offline
```

The stopped SQLite source remains the owner until the new JSON and its receipt have been verified and durably written. The new file remains unavailable until the old path is marked rolled back. A job interrupted after retiring the source can finish by inspecting its original receipt and destination. If more changes were committed before the source was retired, export the current state into another fresh path. Do not reuse an older partial export. Check the original action and attempt references, observation cursor, incident custody, condition and approval history before selecting the new backend.

`pwce-state-backup.mjs` keeps `pwce-state-backup.v1` compatibility. With no explicit path it defaults to SQLite; an explicit `PWCE_STORAGE_BACKEND=json` uses the old default `state.json`. For an explicit existing `PWCE_STATE_PATH`, the file header selects SQLite or legacy JSON unless a backend is specified. A new explicit restore path retains legacy JSON behavior, with `.sqlite`, `.sqlite3` or `.db` selecting SQLite; `PWCE_STORAGE_BACKEND` overrides inference. Thus existing composition calls that pass `world.json` without a backend continue to work. SQLite backup uses a consistent read-only snapshot. Offline SQLite restore builds and verifies a private mode-0600 staging database, checkpoints/closes/fsyncs it, then publishes without overwriting an unrelated destination. A private `.pwce-restore-<destination-hash>/control.sqlite` serializes restorers using the same live/dead-writer custody rules and durably records a versioned prepared receipt before publication. The receipt binds the exact backup bytes, canonical state digest, staged path, device/inode and checkpointed file digest. POSIX custody directories must be private and owned by the caller. Restore can publish beneath an existing `restore-quarantine.json` marker while retaining that marker unchanged; normal runtime construction/read/write still refuses quarantine, without a runtime bypass.

After interruption, repeat with the SAME backup and destination. If publication left two hard links, recovery verifies the recorded device/inode, exactly two links, file digest and absence of WAL/SHM state before removing only the recorded staged alias. A crash after alias removal also resumes. A matching completed receipt acknowledges the existing unchanged file without rewriting it. Another backup, changed published database, substituted staging file, extra alias, unsafe custody directory or unrelated destination fails closed without deleting or replacing that evidence. Unknown/orphaned stages are not automatically deleted; preserve the private receipt directory for inspection. Once the restored store has been opened for writing or changed, an old restore receipt cannot reset it. Runtime authority/source rebinding and quarantine review remain separate. Composition-level encrypted recovery and fresh authority/source rebinding requirements remain in effect.

## Verification and measurement

`test/sqlite-storage.test.js` and its synthetic crash child exercise row isolation, concurrent/duplicate/conflicting/out-of-order ingress, exact history hashes/cursors, failed COMMIT rollback, writer ownership/backpressure, waits without an SQL transaction, current digest compatibility, interrupted import at four stages, legacy migration, bad versions/records/backups/destinations, commit crashes before notification, event replay, checkpointed restore, hard restore crashes before/after publication and alias removal, exact-inode alias cleanup, changed-file/backup rejection, serialized restorers, and physical-action crashes before/after fake target contact. Both legacy and SQLite modes run the existing complete contract/Studio/Gateway/action suites. JSON filesystem-failure tests explicitly keep the JSON adapter; SQLite has independent SQL commit-failure tests, including both incident transports and retry admission.

```sh
node --test --test-timeout=30000
PWCE_STORAGE_BACKEND=sqlite NODE_NO_WARNINGS=1 node --test --test-timeout=30000
npm run validate
```

The new `benchmark-sqlite-storage.mjs` compares the original source against this candidate using identical synthetic dimensions and durable acknowledgement: the original JSON path gets file fsync, rename and parent-directory fsync; SQLite uses WAL FULL. Earlier v1 SQLite event-loop zeros had no timer samples and must be treated as unmeasured. The v2 harness arms a 1ms heartbeat before work and flushes it after the timed window, reports its sample count, and uses null when no sample exists. A synchronous batch can block that timer for its entire duration even when individual request latency is small. `benchmark-sqlite-checkpoints.mjs` measures default 1,000-page automatic checkpoints, a pinned snapshot and a separate-process backup using only disposable synthetic files. Its post-work PASSIVE and TRUNCATE costs are reported separately; WAL salt changes verify that automatic checkpoint reuse was actually exercised.

The legacy benchmark always selects the JSON backend. The durable benchmark uses `PWCE_BENCH_BACKEND` to select JSON or SQLite independently of the Studio setting. For gateway ingestion, the harness counts only committed events. The JSON commit listener observes state changes, so run both revisions with the same version of the harness.

### Compare two recorded runs

See the [29 December comparison](storage-characterization-2026-12-29.md) for the current local measurements, including the longest observed delays during backup and queue pressure.

Use two reports from the same harness, backend, durability policy and workload dimensions. For example, run this from the PWCE checkout.

```sh
node scripts/compare-storage-benchmarks.mjs "$REFERENCE_STORAGE_JSON" "$CANDIDATE_STORAGE_JSON"
```

Check the comparison's backend, durability description, source revisions and sample count. Version 2 reports must contain matching starting state digests for every history size. Cold start times, the longest request and the maximum event loop delay appear separately for both runs. A missing timer observation stays null. The original JSON benchmark has no starting state digest or comparable cold timing data.

The command refuses incomplete or duplicated workloads, rejected version 2 requests and differences in the amount of work. A ratio is unavailable when the measured denominator rounds to zero. These are local measurements. Test crash recovery and choose deployment objectives separately.

## Limits

- Individual SQLite operations are synchronous. The queue lets other callbacks run between commits after about 8 ms of work, with no yield within a SQL write transaction. The streaming digest makes the same check between complete 128 KiB batches. These are scheduling intervals. They do not bound a single synchronous query, filesystem wait or overloaded host.
- Signed extended-year timestamps use a selected-stream compatibility fallback to preserve the previous ICU ordering, hashes and cursor bytes. Ordinary ISO-year histories use indexed pages.
- Cold history fingerprints scan the selected stream. Site/source/entity changes can require an exact material-hash rebuild over history. Preserving the old SHA-256 bytes prevents substituting a counter or Merkle digest. Large projection suffixes still cost proportional work.
- History pages fetch only limit-plus-one rows. A bounded internal cache turns continuing legacy offset cursors into index seeks without changing their bytes. A deep cursor after restart or cache eviction falls back to indexed OFFSET work; initial fingerprints still scan their selected stream.
- Legacy full snapshots/subscribers and offline import/export remain proportional to total state. Compact notifications are the intended runtime path.
- Benchmark bytes distinguish JSON payload writes, SQLite changed-row payload and appended WAL frames. Physical device writes, filesystem amplification and deferred checkpoint work are not claimed as measured. Warm steady-state results do not establish cold-start or arbitrary metadata-update capacity.
- No new public wire contract, composition compatibility revision pair, browser acceptance, production durability SLA, power-loss hardware test, live effect or deployment acceptance is claimed. Hard process crashes, SQL rollback and synthetic replay are distinct evidence.
