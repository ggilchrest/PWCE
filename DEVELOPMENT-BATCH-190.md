# Development batch 190 — password sign-in and persistent synthetic review

Status: `verified` for source/archive behavior; integrated release remains `inProgress`. PWCE source `e32fe8ad342dc8da79498bf962e7bce5b5b6752a`, composition `774ed655297245e4ff41e8e1ec9b910c323fb940`, Lifestream `666e1f2b1ad5ec4a7c85d23ac85e2f0943531c1a`, specifications `8a531289b9c47332e19048a95a68d81970308cbd`.

Password-only Studio accounts now return401/sign-in-required while signed out instead of503/token-not-configured. Protected data remains denied.383 source and383 extracted PWCE tests pass;104 composition source/extracted checks pass, zero skips. Offline installation/build and93 documentation links pass. Desktop release note and mobile QA render checks pass. See [release note](docs/user-docs/releases/2026-09-25-password-sign-in-required.html) and its canonical QA link.

Composition provides a persistent, authenticated synthetic Studio with full, partial, failed and expired examples; actual90-second silent watermarked MP4 playback, seek, close, sign-in/out, storage restart and retained identity pass. Physical capture stays disabled even when separate permissions are edited. Native generated media is software evidence only. No camera/microphone, notification delivery or new Human acceptance.

Existing selected ai5090 provider connectivity is restored through unchanged loopback SSH forwards; installed candidate remains unchanged. Original physical and release gates remain. Next: continue exact joined candidate/provider qualification without activating capture or world effects.
