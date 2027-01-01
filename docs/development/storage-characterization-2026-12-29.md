# Local storage comparison · 29 December 2026

Keep SQLite for the **one-writer local Studio profile** on a private disk. Every run recovered the 255 acknowledged observations in order, rejected 16 excess requests as busy, refused a second writer and avoided repeating the pending external action. The test target counted calls in memory. It did not contact real devices.

The candidate left shorter gaps between opportunities for other work during source changes, queue pressure and backup. Some individual operations took longer. These runs do not establish shared storage, power-loss durability, production limits or PostgreSQL performance. The general PostgreSQL requirement remains open until the deployment owner selects the workload, durability and recovery targets.

## Results

All times are milliseconds. The delay columns measure the longest event-loop stall in each burst. They measure scheduling, independently of request time. Each p95 is the nearest rank within that run. For the seven cold history requests, p95 is the maximum.

| Run | Source update p95 | Source delay | Full queue p95 | Queue delay | Backup delay | Read count during backup | Backup duration | Cold history p95 | Warm history p95 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| reference-1 | 23.185 | 1077.57 | 102.809 | 108.17 | 253.22 | 622 | 431.52 | 14.98 | 0.314 |
| candidate-1 | 22.913 | 67.63 | 107.416 | 10.06 | 17.15 | 709 | 399.0 | 15.954 | 0.321 |
| candidate-2 | 25.542 | 71.04 | 106.773 | 10.2 | 17.18 | 698 | 508.48 | 17.386 | 0.374 |
| reference-2 | 24.724 | 1144.2 | 105.416 | 110.71 | 196.35 | 625 | 377.18 | 15.341 | 0.335 |

## Reproduce

Use the [original commands and dimensions](storage-characterization-2026-12-23.md#reproduction) from the candidate checkout for both source trees. Use the same local disk and a new private output folder for each run. Compare matching report pairs with the [storage comparison command](storage-scaling.md#compare-two-recorded-runs).

- Reference source `7e5181a65cef17099eb35e9f167c8243a9534c86`.
- Candidate source and measurement tools `b9e5800206c3545eae50d2d625a7240083fab059`.
- Shared macOS arm64 host, Node 24.14.1, SQLite 3.51.2, one writer, WAL with FULL synchronization, 256 pending or active mutations.
- Tue Dec 29 19:52:14 UTC 2026 to Tue Dec 29 19:53:18 UTC 2026. Other local work could affect timing.
- Each run included 48 workload combinations with 48 measured requests each. There were three history sizes (100, 1,000 and 10,000), one or eight callers and eight workloads. Initial state digests matched.
- Four checkpoint cases per run with 256 samples each and eight callers. The pinned reader prevented early truncation. Final truncation succeeded, and backup overlapped foreground work.
- Restart, queue and backup checks used 10,000 records. Each run made one call to the simulated target and zero recovery calls.

## Local report digests

```text
9469add0d558d95846e0010e9d6263e00624710d824a9480b6c7e06fa1d367d1  reference-1-storage.json
254fc50386d8c0e6812c6afdeff9452fe0bcc226c9b2bb97d297f14942c45ad7  reference-1-checkpoints.json
fdb9abd9a939f08057d5f1c300e0a1ff3508a5ca398b95791dd12f3d478f42c4  reference-1-recovery.json
baf0dbca40623169ef8d91e240b144a3b8d09aabed96a911b8411490cf91361f  candidate-1-storage.json
b74ad3987e5939add6d15fb9732798bf5d8151217fc5cf6f85fe44199d8c459f  candidate-1-checkpoints.json
53ec0251a6357aa9391524b13ebaf7f09cc7f202a4c21c310f1663f13f6f522e  candidate-1-recovery.json
cdc80fa87af893fc1bd0b1ee624b3cae7cee5cdcfcb0c8a49eb4daa345eaff45  candidate-2-storage.json
66f39385d683989d47ceac903c8061f6268c8d079617f97e4f7d1129a6909862  candidate-2-checkpoints.json
3fa9f5ddb70580434a5c6903fc167627b9fd236fd721750c19dc093b607628ae  candidate-2-recovery.json
fc16e25cb33412d3e37f8be1de2919d083a61f0be53d0e979b54fb025331ae13  reference-2-storage.json
51ca39507d88d59a64713dc659d51ed29cf5e18252a220e92c6956f08417be78  reference-2-checkpoints.json
23cddf5f2e76754d7037d76d03a4b960fb1dac1c073f0c9ed7c28d272e5b05dd  reference-2-recovery.json
f3bf46ccc2753a712fc427244f08d5ac7d3e4e6a5f1dd078cee7c76a510a0565  comparison-1.json
26c63ca474e457de7a62910492ff055fabc680dd202c08cd801a676b5b09a2b4  comparison-2.json
```
