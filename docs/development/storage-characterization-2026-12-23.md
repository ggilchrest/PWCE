# Local Studio storage measurements · 23 December 2026

The selected local profile uses one SQLite schema 1 database, WAL and FULL synchronization. A second writer was refused. Every run recovered all 255 acknowledged observations in admission order, returned a typed busy response to 16 excess submissions with a 256-entry queue and recovered a pending attempt without a second target call. The original synthetic target was blocked while a separate SQL writer transaction could begin and roll back. No operational state was used.

These are software and timing observations on a shared Apple M3 Max, 16 CPU cores, 128 GiB memory, local APFS with 4096-byte allocation, macOS 27.2.1 arm64, Node 24.14.1 and SQLite 3.51.2. There is no selected production service-level objective. The filesystem cache was not flushed. Results vary with concurrent host work, especially during the first post-change comparison. No deployment, physical target or PostgreSQL qualification is implied.

## Revisions and method

- The reference uses `7e5181a65cef17099eb35e9f167c8243a9534c86`. Both input and output formats stay with their original owners.
- The Original series tested the publication fix at `8393b8c72c5660d63c1fdfe1815816d1aa5f2519`. The First and Repeat series tested `e8ca6a60bc1909a16e192b084dcd958ced8b08e6`, which allows callbacks between consecutive commits and during large streaming digests. The reporter source is identical in all three series.
- All generated starting state digests matched across all 12 runs. The storage jobs use three history sizes, eight workload types, one and eight callers and eight subscribers for the subscriber case. Each of 48 rows has a separate first request and 48 measured warm requests. The checkpoint series uses four modes with 256 writes and eight callers per mode. The additional recovery series uses seven fresh connections, 48 deep-page reads, 48 source changes and a snapshot concurrent with current queries.
- Measurement uses monotonic elapsed time. p95 is the nearest rank in a single run. Event-loop delay is the maximum positive lag of the 1 ms callback in the named burst. It includes synchronous work and scheduler delay. It can substantially exceed any individual operation. Throughput is completed requests per second. Growth is observed file size, excluding physical device write amplification.

- w11-pair · Wed Dec 23 16:58:19 UTC 2026 · Wed Dec 23 16:59:21 UTC 2026
- w11-final · Wed Dec 23 17:01:12 UTC 2026 · Wed Dec 23 17:03:04 UTC 2026
- w11-repeat · Wed Dec 23 17:03:26 UTC 2026 · Wed Dec 23 17:04:57 UTC 2026

## Delay during uninterrupted bursts

The earlier queue could finish a long chain of promises before allowing a waiting timer or cancellation to run. The current queue yields between commits after about 8 ms of elapsed work. A single synchronous operation can still take longer. Compare all runs below, including the busy-host outliers.

| Series | Source metadata p95 ms | Source burst max lag ms | Queue max lag ms | Backup max lag ms | Current reads during backup | Backup ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original reference-1 | 28.708 | 1114.91 | 104.406 | 195.636 | 677 | 370.262 |
| Original candidate-1 | 23.988 | 1102.364 | 106.475 | 203.316 | 671 | 430.83 |
| Original candidate-2 | 23.229 | 1082.482 | 107.355 | 197.694 | 630 | 365.025 |
| Original reference-2 | 25.827 | 1142.057 | 124.187 | 197.161 | 703 | 372.391 |
| First reference-1 | 136.788 | 2419.556 | 899.109 | 528.275 | 1155 | 1076.615 |
| First candidate-1 | 169.479 | 328.974 | 11.675 | 100.371 | 1584 | 1774.908 |
| First candidate-2 | 24.942 | 70.667 | 9.922 | 18.535 | 703 | 377.265 |
| First reference-2 | 22.727 | 1073.78 | 108.773 | 193.911 | 776 | 368.11 |
| Repeat reference-1 | 111.197 | 2585.296 | 189.716 | 317.55 | 986 | 620.148 |
| Repeat candidate-1 | 46.653 | 139.211 | 12.619 | 18.999 | 1355 | 657.616 |
| Repeat candidate-2 | 26.627 | 68.761 | 10.353 | 17.569 | 746 | 363.106 |
| Repeat reference-2 | 51.317 | 2074.76 | 310.483 | 326.435 | 1170 | 720.316 |

## Read, write and restart latencies

The Repeat series uses 10,000 observations. Current, Gateway and ingestion rows use eight callers. Each cold history read resumes at offset 3975 on a newly opened connection. Warmup times below are single first requests. Cold restart rows use seven samples and report their distribution separately.

| Repeat | Workload | n | First ms | p50 ms | p95 ms | Max ms | Requests/s | Max lag ms | File growth bytes | End WAL bytes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| reference-1 | current | 48 | 6.09 | 0.149 | 0.259 | 0.277 | 40683.724 | 0.22 | 0 | 0 |
| reference-1 | history | 48 | 32.394 | 1.051 | 1.654 | 1.929 | 6149.247 | 6.85 | 0 | 0 |
| reference-1 | pagination | 48 | 14.789 | 1.608 | 2.19 | 2.434 | 4524.265 | 9.722 | 0 | 0 |
| reference-1 | audit | 48 | 1.113 | 1.834 | 2.286 | 2.501 | 3994.064 | 11.05 | 0 | 1223672 |
| reference-1 | ingest | 48 | 1.518 | 3.844 | 4.891 | 5.589 | 1881.083 | 24.553 | 0 | 4305432 |
| reference-1 | subscribers | 48 | 1.717 | 4.402 | 6.031 | 6.22 | 1647.413 | 28.175 | 0 | 4305432 |
| reference-1 | gatewayCurrent | 48 | 21.964 | 1.957 | 3.788 | 4.292 | 3443.74 | 12.978 | 0 | 1268992 |
| reference-1 | gatewayIngest | 48 | 1.478 | 4.651 | 5.498 | 5.994 | 1637.974 | 28.339 | 0 | 5084112 |
| reference-1 | reopen | 7 | — | 0.975 | 1.485 | 1.485 | 937.699 | — | — | — |
| reference-1 | currentAfterRestart | 7 | — | 0.123 | 0.208 | 0.208 | 7572.013 | — | — | — |
| reference-1 | deepHistoryAfterRestart | 7 | — | 19.456 | 175.541 | 175.541 | 23.785 | — | — | — |
| reference-1 | deepHistoryWarm | 48 | — | 0.421 | 0.508 | 0.639 | 2196.591 | 21.043 | — | — |
| reference-1 | sourceMetadataInvalidation | 48 | — | 45.56 | 111.197 | 178.12 | 18.563 | 2585.296 | — | — |
| reference-1 | saturatedObservationQueue | 255 | — | 105.675 | 181.029 | 186.664 | 1338.004 | 189.716 | — | — |
| reference-1 | typedBusyResponse | 16 | — | 0.361 | 0.734 | 0.734 | 83.953 | — | — | — |
| reference-1 | currentDuringBackup | 986 | — | 0.018 | 0.042 | 0.202 | 1589.942 | 317.55 | — | — |
| reference-1 | Recovery file growth after queue and action | — | — | — | — | — | — | — | 704512 | 0 |
| candidate-1 | current | 48 | 1.096 | 0.171 | 0.239 | 0.357 | 37223.73 | 0.329 | 0 | 0 |
| candidate-1 | history | 48 | 15.496 | 0.797 | 0.839 | 1.001 | 9528.931 | 4.067 | 0 | 0 |
| candidate-1 | pagination | 48 | 14.39 | 1.649 | 1.787 | 1.879 | 4646.398 | 9.364 | 0 | 0 |
| candidate-1 | audit | 48 | 1.101 | 1.692 | 1.897 | 2.257 | 4452.449 | 7.211 | 0 | 1223672 |
| candidate-1 | ingest | 48 | 1.047 | 4.839 | 8.514 | 9.241 | 1466.933 | 10.969 | 0 | 4305432 |
| candidate-1 | subscribers | 48 | 1.802 | 5.112 | 5.986 | 6.917 | 1505.078 | 7.461 | 0 | 4305432 |
| candidate-1 | gatewayCurrent | 48 | 22.518 | 2.019 | 3.215 | 3.807 | 3430.389 | 7.794 | 0 | 1268992 |
| candidate-1 | gatewayIngest | 48 | 1.019 | 5.114 | 6.287 | 6.897 | 1487.398 | 8.102 | 0 | 5084112 |
| candidate-1 | reopen | 7 | — | 1.562 | 3.65 | 3.65 | 553.719 | — | — | — |
| candidate-1 | currentAfterRestart | 7 | — | 0.156 | 0.313 | 0.313 | 5762.498 | — | — | — |
| candidate-1 | deepHistoryAfterRestart | 7 | — | 26.702 | 34.747 | 34.747 | 38.295 | — | — | — |
| candidate-1 | deepHistoryWarm | 48 | — | 0.509 | 0.623 | 0.625 | 1818.991 | 25.658 | — | — |
| candidate-1 | sourceMetadataInvalidation | 48 | — | 31.349 | 46.653 | 47.158 | 29.006 | 139.211 | — | — |
| candidate-1 | saturatedObservationQueue | 255 | — | 84.756 | 142.985 | 148.889 | 1676.13 | 12.619 | — | — |
| candidate-1 | typedBusyResponse | 16 | — | 0.268 | 0.547 | 0.547 | 105.169 | — | — | — |
| candidate-1 | currentDuringBackup | 1355 | — | 0.021 | 0.082 | 1.634 | 2060.473 | 18.999 | — | — |
| candidate-1 | Recovery file growth after queue and action | — | — | — | — | — | — | — | 704512 | 0 |
| candidate-2 | current | 48 | 1.189 | 0.167 | 0.29 | 0.311 | 35270.336 | 0.407 | 0 | 0 |
| candidate-2 | history | 48 | 14.327 | 0.83 | 0.919 | 1.029 | 9043.38 | 4.341 | 0 | 0 |
| candidate-2 | pagination | 48 | 14.817 | 1.668 | 2.098 | 2.445 | 4423.878 | 9.887 | 0 | 0 |
| candidate-2 | audit | 48 | 1.097 | 1.701 | 2.157 | 2.319 | 4322.913 | 7.185 | 0 | 1223672 |
| candidate-2 | ingest | 48 | 1.056 | 4.073 | 5.453 | 5.782 | 1774.79 | 7.699 | 0 | 4305432 |
| candidate-2 | subscribers | 48 | 1.635 | 4.747 | 5.678 | 6.215 | 1612.404 | 7.508 | 0 | 4305432 |
| candidate-2 | gatewayCurrent | 48 | 24.934 | 2.049 | 2.943 | 3.569 | 3621.685 | 7.47 | 0 | 1268992 |
| candidate-2 | gatewayIngest | 48 | 1.054 | 5.728 | 6.662 | 7.151 | 1348.173 | 7.659 | 0 | 5084112 |
| candidate-2 | reopen | 7 | — | 0.835 | 2.029 | 2.029 | 950.296 | — | — | — |
| candidate-2 | currentAfterRestart | 7 | — | 0.081 | 0.11 | 0.11 | 11525.821 | — | — | — |
| candidate-2 | deepHistoryAfterRestart | 7 | — | 13.331 | 14.896 | 14.896 | 74.224 | — | — | — |
| candidate-2 | deepHistoryWarm | 48 | — | 0.288 | 0.338 | 0.36 | 3226.737 | 14.039 | — | — |
| candidate-2 | sourceMetadataInvalidation | 48 | — | 21.269 | 26.627 | 31.279 | 43.079 | 68.761 | — | — |
| candidate-2 | saturatedObservationQueue | 255 | — | 75.28 | 123.617 | 127.958 | 1953.454 | 10.353 | — | — |
| candidate-2 | typedBusyResponse | 16 | — | 0.258 | 0.557 | 0.557 | 122.57 | — | — | — |
| candidate-2 | currentDuringBackup | 746 | — | 0.012 | 0.035 | 0.114 | 2054.499 | 17.569 | — | — |
| candidate-2 | Recovery file growth after queue and action | — | — | — | — | — | — | — | 704512 | 0 |
| reference-2 | current | 48 | 0.788 | 0.147 | 0.381 | 0.531 | 34415.781 | 0.461 | 0 | 0 |
| reference-2 | history | 48 | 14.274 | 0.793 | 1.327 | 1.734 | 8326.467 | 4.799 | 0 | 0 |
| reference-2 | pagination | 48 | 14.562 | 1.62 | 1.693 | 1.788 | 4823.636 | 9.003 | 0 | 0 |
| reference-2 | audit | 48 | 1.181 | 1.799 | 2.077 | 2.386 | 4129.136 | 10.658 | 0 | 1223672 |
| reference-2 | ingest | 48 | 1.126 | 3.938 | 4.243 | 4.944 | 1957.403 | 23.564 | 0 | 4305432 |
| reference-2 | subscribers | 48 | 1.81 | 4.922 | 5.507 | 5.943 | 1569.2 | 29.623 | 0 | 4305432 |
| reference-2 | gatewayCurrent | 48 | 22.586 | 2.231 | 4.203 | 4.877 | 3116.765 | 14.438 | 0 | 1268992 |
| reference-2 | gatewayIngest | 48 | 1.972 | 9.825 | 12.848 | 13.266 | 760.386 | 62.18 | 0 | 5084112 |
| reference-2 | reopen | 7 | — | 1.755 | 2.831 | 2.831 | 502.634 | — | — | — |
| reference-2 | currentAfterRestart | 7 | — | 0.159 | 0.754 | 0.754 | 3688.256 | — | — | — |
| reference-2 | deepHistoryAfterRestart | 7 | — | 28.945 | 125.332 | 125.332 | 22.667 | — | — | — |
| reference-2 | deepHistoryWarm | 48 | — | 0.588 | 0.716 | 0.741 | 1594.347 | 29.393 | — | — |
| reference-2 | sourceMetadataInvalidation | 48 | — | 42.694 | 51.317 | 78.787 | 23.16 | 2074.76 | — | — |
| reference-2 | saturatedObservationQueue | 255 | — | 179.016 | 296.097 | 304.462 | 819.402 | 310.483 | — | — |
| reference-2 | typedBusyResponse | 16 | — | 0.498 | 0.958 | 0.958 | 51.413 | — | — | — |
| reference-2 | currentDuringBackup | 1170 | — | 0.022 | 0.098 | 0.23 | 1624.288 | 326.435 | — | — |
| reference-2 | Recovery file growth after queue and action | — | — | — | — | — | — | — | 704512 | 0 |

## Checkpoint pressure

The default is 1,000 pages. Ordinary request measurements defer checkpointing. The pinned reader deliberately prevents truncation. Every such run refused early truncation and reached zero WAL bytes after releasing the reader. The other backup case uses the real read-only snapshot exporter in a separate process. The passive and final truncation probes occur outside the timed write window.

| Repeat | Profile | Writes/s | p50 ms | p95 ms | Max ms | Max lag ms | WAL peak bytes | Passive ms | Final truncate ms | Backup overlap ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| reference-1 | deferred | 1322.68 | 5.281 | 9.057 | 18.448 | 192.874 | 21996712 | 3.682 | 1.412 | — |
| reference-1 | automatic | 874.065 | 6.2 | 33.04 | 79.934 | 291.996 | 4202432 | 1.264 | 0.38 | — |
| reference-1 | pinned-reader | 1760.129 | 4.45 | 5.329 | 6.063 | 146.138 | 21996712 | 0.369 | 4.263 | — |
| reference-1 | backup-cli-equivalent | 890.473 | 6.949 | 24.146 | 35.11 | 286.601 | 22009072 | 0.167 | 3.917 | 286.927 |
| candidate-1 | deferred | 1786.741 | 4.246 | 5.44 | 9.559 | 16.81 | 21984352 | 2.923 | 0.877 | — |
| candidate-1 | automatic | 878.942 | 7.2 | 20.656 | 34.921 | 18.217 | 4202432 | 1.769 | 0.274 | — |
| candidate-1 | pinned-reader | 1039.396 | 7.178 | 10.659 | 12.468 | 16.123 | 22054392 | 0.489 | 3.961 | — |
| candidate-1 | backup-cli-equivalent | 1095.097 | 7.007 | 9.012 | 12.405 | 16.351 | 22029672 | 0.282 | 4.378 | 232.898 |
| candidate-2 | deferred | 1833.752 | 4.086 | 5.569 | 9.575 | 17.046 | 21984352 | 2.854 | 0.823 | — |
| candidate-2 | automatic | 1951.133 | 3.786 | 5.865 | 7.642 | 16.082 | 4202432 | 1.348 | 0.185 | — |
| candidate-2 | pinned-reader | 1793.305 | 4.344 | 5.628 | 6.946 | 15.44 | 21971992 | 0.284 | 3.102 | — |
| candidate-2 | backup-cli-equivalent | 1472.126 | 4.281 | 7.071 | 31.042 | 15.998 | 21967872 | 0.168 | 4.488 | 173.484 |
| reference-2 | deferred | 497.288 | 12.087 | 38.045 | 56.704 | 514.193 | 21971992 | 4.35 | 2.019 | — |
| reference-2 | automatic | 2175.383 | 3.209 | 5.274 | 6.713 | 116.782 | 4202432 | 1.19 | 0.211 | — |
| reference-2 | pinned-reader | 622.087 | 6.946 | 35.343 | 162.345 | 412.216 | 21971992 | 0.288 | 3.258 | — |
| reference-2 | backup-cli-equivalent | 644.713 | 9.332 | 31.087 | 42.329 | 396.252 | 21996712 | 0.341 | 5.911 | 395.958 |

## Reproduction

Run in a prepared candidate checkout. Use fresh reference and candidate worktrees with their locked dependencies, private disposable temporary directories and an output directory outside Git. Set ROOT to one owner root per trial. Repeat in the order reference, candidate, candidate, reference. The smoke checks reject unrecognized backend choices, invalid checkpoint experiments and lost attempts.

~~~sh
export PWCE_BENCH_SOURCE="$ROOT" PWCE_BENCH_REVISION="$(git -C "$ROOT" rev-parse HEAD)"
export PWCE_BENCH_BACKEND=sqlite PWCE_BENCH_HISTORY=10000 PWCE_BENCH_HISTORIES=100,1000,10000 PWCE_BENCH_SUBSCRIBERS=8 PWCE_BENCH_OPENS=7
PWCE_BENCH_SAMPLES=48 PWCE_BENCH_CONCURRENCY=1,8 node --expose-gc scripts/benchmark-sqlite-storage.mjs
PWCE_BENCH_SAMPLES=256 PWCE_BENCH_CONCURRENCY=8 node --expose-gc scripts/benchmark-sqlite-checkpoints.mjs
PWCE_BENCH_SAMPLES=48 node --expose-gc scripts/benchmark-sqlite-recovery.mjs
node --test --test-concurrency=2 test/{storage-*,sqlite-storage,backup-stream,history-query-compatibility,incident-recovery,urgent-conditions}.test.js
~~~

The separate parity run checked the original cursor, condition and approval, incident retention metadata, event sequence, attempt identity and post-cutover writes on JSON, SQLite and a new rollback export. Crash tests stopped nine points of import and seven of rollback. The combined macOS run had 87 passing checks and two platform exclusions for Linux inherited ACLs and Windows path aliases. The same revision on isolated Linux arm64, Node 24.14.1 (image ID `sha256:18891fbd47ac7b0b996ca71c5e7db5ad8043d3ab40b3fc21f118d6ef287a851d`) passed 88 checks. Inherited ACLs needed a disposable volume with ACL support. The initial tmpfs run skipped that case. Windows path aliases remain a separate qualification.

## Input and result digests

Synthetic input SHA-256 values for the storage and checkpoint sets in order.

~~~json
[{"100": "937aabb103a93fa359a469feec9f78a5292b0769e0ce8bdef6654c58418d6f4c", "1000": "1c80b0e97293c0e9f5ecbf26a0999036df815e3197d874b301387e4d0e869ae1", "10000": "def654cf802cc937a4b8bfa8f72faf044b76eb8733579201872a0934d73a6997"}, "c5fedfb4ce590a1edb6d124300b9aa8e52ab2f894459b99e79e02ce2c13cfb13"]
~~~

Local full results are retained outside the repository. The digest of each redacted measurement file follows.

~~~text
47013f86c76868e338821e516aa016dce865d0b507b55b49acc5735a419d96ef  w11-pair/reference-1-storage.json
991ec18802d15a9e9fa68ff01d8fcb6b30060e72886559cd4b2c4cdccfad8050  w11-pair/reference-1-checkpoints.json
de850a6516e33bf5155233fe0d5880b227288c71ed029d9df2a0c4f8aa7164ab  w11-pair/reference-1-recovery.json
7cf2a8435a7f8ad5b8057019f5d4599f7aba4345ceb2c44657d501ac5fa1f465  w11-pair/candidate-1-storage.json
0109409b2e269cefc8177027ee9de2f9d240e99a8acc60bcc80232461553b2a2  w11-pair/candidate-1-checkpoints.json
b04d15121509437a3519346a4b779333eeffb34eea21f47ae61dc043a2ac783f  w11-pair/candidate-1-recovery.json
1034f42e378f8e4670c78ca82b222c265d9e82369a8ca2b861fd652206d5bbe1  w11-pair/candidate-2-storage.json
73fa80cdd5c50ae8c2daab90b569c99eef113078a13c2b64a83a316a3abd06f9  w11-pair/candidate-2-checkpoints.json
d5c5929e66947830979077adfea5e65fa987f303f641bd565f89e7fe9baab3ad  w11-pair/candidate-2-recovery.json
441f361be93a53b1feb4d6e692f447ce1e6f6bf2ac8aa1525333ac9cad6eedf5  w11-pair/reference-2-storage.json
0134bcd5e09ec67dfa010cdf8fdf780738fc909226eed615ef69846d551cd408  w11-pair/reference-2-checkpoints.json
ca892ccb748af025bf9cbab6082c5b359aabf428aa815226cb0f961491fb8238  w11-pair/reference-2-recovery.json
e1bb9d05561987aa3ec13a4cf6e1ee4b1f59569b1f676eaa3dd0d50ea5901765  w11-final/reference-1-storage.json
d1692db1f3abb73ce505bdab4c2b1f079de1221d49a8eb944b94df12693d1bf9  w11-final/reference-1-checkpoints.json
982e763c730065e54251c8b7373ed38f889b190a91fc5aecddc80e600a00c320  w11-final/reference-1-recovery.json
dabea2cd57c57376455c56e0135d95dc6c78ed50f48d09777793fdebfccbe4de  w11-final/candidate-1-storage.json
47a4ea89ca7c799eb2e24f8143a0694ae889a07d1ab450067bb8e088efa64743  w11-final/candidate-1-checkpoints.json
a392b5a166604f12c928794abb25e48b4ee78e7b08633123145db4cb6f836ef9  w11-final/candidate-1-recovery.json
7e09d6796c5f1e510e8c600debcf38e3fbc73bb1bcc856d7a7366c46d1a944c8  w11-final/candidate-2-storage.json
7d1ae90b8b7f4d405be2274b238f6b9166a73a0d686b631a7b7798a70f8c0cba  w11-final/candidate-2-checkpoints.json
babb46275df4107992938a591b224c1d9a6513e42d23697160f3479eeaa859e1  w11-final/candidate-2-recovery.json
7d007c436b43be6a532e714199e3383e11b2e64124ffa24bc0dc078806d6c92b  w11-final/reference-2-storage.json
7d6ce448a7aeb636dcf7ef777860ec60826dd3a7e2cb0f5dfe434175417a0d03  w11-final/reference-2-checkpoints.json
ff23f25f7f90e85ba26b4682bdb7c6168348fd7f4376948b6d9525ea6cecdd59  w11-final/reference-2-recovery.json
a2bae0a59591e5f289176ae2cfbfce9586075726933e6cf3b02bbb7d13869d9f  w11-repeat/reference-1-storage.json
94de448876b8c2b4ac3b45599ef78fcaf12e4b19485b6bbdf48380edb6ff3604  w11-repeat/reference-1-checkpoints.json
f4935279056672d4e5d09b098cb7be9f714efc443d348a08a7fb47ac1ff37789  w11-repeat/reference-1-recovery.json
2e9d7033ada6407da7019a68c28f80d43de0afa28352910135c785656cd014a5  w11-repeat/candidate-1-storage.json
be8a00e73d960d767eb91a2e2e37430f3a32a51f2387ab12c8c5543eece837cd  w11-repeat/candidate-1-checkpoints.json
b35190edf753fe96912a0c077ea5e3bcef49e63b86e3e3d5cde372582b9e84f4  w11-repeat/candidate-1-recovery.json
ca18dcbf177ac0606fd43b6ec82aae70e8afc0ccb16e6430e934fc9a96f82760  w11-repeat/candidate-2-storage.json
bc95b370b52ab56f3fe59bec334897f592cb2c44381c44f1aecb85f1d2a88f0a  w11-repeat/candidate-2-checkpoints.json
d861ca733c6247d0f17568020af21edd58199e57cd84acebdb2c1f77bb5b5145  w11-repeat/candidate-2-recovery.json
c1fe4ee5a71e6f4abefaa59f3a300337747e59baf4b2224c9ac85effa1f83e27  w11-repeat/reference-2-storage.json
559bd7201d4dddf43bf6f93931e0b0779b8ca8012e2189f516882e9e152c564b  w11-repeat/reference-2-checkpoints.json
e6d6342ba16b2a0489ede11959f4af24686b21aeea43d9bec6120b545da6651b  w11-repeat/reference-2-recovery.json
~~~
