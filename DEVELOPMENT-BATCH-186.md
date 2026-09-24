# Development batch186 — owner recording policy settings

Status: `verified` for local policy/UI components; `inProgress` for integrated recorder activation and automatic observation. Implementation `ef518b0344a44f972af9e48aafa17700289f59cb`; specification `66d3194e5f6c35355f1766a16c1abfed00a94fb2`. HR-042 and existing authority/privacy/acceptance criteria remain unchanged.

Studio now saves site-scoped camera-zone settings under current authenticated authority. Settings edits withdraw separate observation and recording permissions; each can be allowed or withdrawn independently. Concurrent/stale writes fail by revision. Source disappearance prevents fresh grants but cannot prevent withdrawal. Invalid persisted permissions fail closed. The policy audit excludes labels, native device IDs and raw principal/scope values.

The new page explicitly says no capture runner is connected. Policy intent is not capture or an enrollment result. A composition host must separately reconcile the approved revision with physical selection, OS permission and an exclusive lease. No microphone, observation interpreter, alerts or memory source is activated by these controls. The existing local recorder supports bounded stills; continuous clip coverage is not claimed.

Verification at this source:

- Full producer suite:373/373 pass, zero skipped,2480.122083ms before the final CSS refinement and delayed-response browser assertion.
- Exact archive, offline installation, complete suite:373/373 pass, zero skipped,3477.956166ms. This includes the final source and actual authenticated Studio UI/API.
- Final focused browser:1/1 pass, zero skipped,2781.66575ms. Save, both allow/withdraw controls, edit, cancel, hide, site change, blur, late-response suppression and return navigation are covered. Desktop/mobile screenshots were directly inspected. No overflow or page errors.
-13 foundation vectors /3 manifest checks pass; public Gateway contracts are unchanged. A compatibility CLI was initially invoked without the required lock, then with a composition-format lock incompatible with that utility's schema. These are harness diagnostics, not compatibility passes; no replacement lock was manufactured. Existing contract conformance tests pass in the full suite.
-7 affected documentation pages /81 local links pass. New manual/QA/release pages and both indexes are updated. Five screenshots use only synthetic records/media; three incident-review screenshots were recaptured after the navigation change.
- Source archive SHA256 `1c5836946a53bf50b4be55ea436eae02d3edd69fc5f79c66dd116f67f00f9040`, 3665920bytes /493members; no private physical-ID matches. Archive excludes the independent specifications root.

Initial test harness errors (missing bundled browser and a415 expectation where existing JSON validation returns400) were corrected to the established local Chrome channel and400 behavior. Earlier diagnostics remain operator-local. No browser/runtime download, push, publication, live source, remote notification, installed candidate modification or Human acceptance occurred.

Next: connect approved policy revisions and withdrawals to the composition recorder lease lifecycle, then qualified automatic audience observations, using synthetic sources first. Update product acceptance journeys when the successor runtime is promoted. Installed PWCE remains1da5d9b; full T5 and v0.1 acceptance are not closed.
