# Changelog

All notable changes to this project will be documented in this file.

This project follows semantic versioning.

## [0.2.10] - 2026-12-29

### Changed

- Dependabot: chore(deps-dev): bump @types/node from 26.6.11 to 26.6.12 in the npm-dependencies group across 1 directory (#100).

## [0.2.9] - 2026-12-23

### Changed

- Bump the Pi SDK dev dependencies (`@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`) from 1.7.0 to 1.8.0 with the merged Dependabot group update (#99), and align `EXTENSION_VERSION`, the README pinned install example and the README status-line example with the release version.

## [0.2.8] - 2026-12-07

### Fixed

- Quote the status line the clipboard requirement actually shows. The README listed `SW paste: clipboard needs Windows PowerShell`, but `statusText()` emits `SW paste v${EXTENSION_VERSION}: clipboard needs Windows PowerShell`; it now documents the version-prefixed shape (`SW paste v<version>: clipboard needs Windows PowerShell`) with the current release as an example.
- Stop calling the bridge Windows-gated by default. It has been default-on on every host since the default-on change: `defaultMode()` resolves `PI_SUPERWHISPER_PASTE` with `on` as the default, and a host without `powershell.exe` starts no clipboard polling and reports the requirement instead of pasting nothing silently. The Features line no longer adds "on Windows".
- Scope the PowerShell requirement paragraph to the `clipboard` source. `startPolling` skips the capability probe for the `recording` source, so the README no longer implies the whole bridge is blocked on a host without PowerShell; the paragraph now matches `docs/examples.md`, which already gated only the clipboard path.
- No behaviour change: this release corrects documentation that had drifted from the shipped code. `README.md` carries the corrected wording.

## [0.2.7] - 2026-12-07

### Fixed

- Size the clipboard read buffer for the JSON the probe actually writes, not for the raw text. `readClipboardSnapshot` bounded PowerShell stdout with `limit * 4 + 1024` bytes, but the child writes `ConvertTo-Json -Compress` output, where a control character costs six bytes as `\u0000` and `"` or `\` costs two. A clipboard holding about 5500 control characters (a pasted log, or a corrupted clipboard) reached ~33 KB, `execFileAsync` rejected with `ENOBUFS`, and the poll reported every read as `clipboard read failed` even though the clipboard and PowerShell were fine.
- The buffer now comes from `clipboardReadMaxBuffer(limit)`: six bytes per code unit plus a fixed allowance for `ownerProcessName`, `ownerProcessPath` and the wrapper keys. The bound still follows the configured `PI_SUPERWHISPER_PASTE_MAX_CHARS` instead of becoming a fixed ceiling, and a genuinely oversized or failed read still yields no snapshot rather than throwing.
- The script-side truncation at `limit` and the JavaScript `truncateClipboardText` code-point rule are unchanged.

## [0.2.6] - 2026-12-05

### Fixed

- Resume the recording listing in the tick that drops a stale folder. When a pending recording is given up, that same poll pass now returns to the idle cadence and lists the recordings folder, so a second dictation captured in the same 2.5 s window is delivered immediately instead of waiting for the next idle poll.
- Let a given-up recording be delivered after a retry. A recording dropped because its folder vanished or its `meta.json` never produced text is no longer marked as handled: the same id is re-considered once its `meta.json` changes, so a retry that completes is pasted exactly once. A leftover folder that never changes is still not re-read on every idle poll, and the debug log keeps `folder gone` and `no result` distinguishable.
- Nothing changes for the delivery contract: one paste per recording, no duplicates, transcriptions at or below the start-time high-water mark stay ignored, and a half-written `meta.json` still retries on the hot cadence. `DEFAULT_FRESH_MS`, `DEFAULT_POLL_MS`, `DEFAULT_HOT_POLL_MS` and the focus gating are untouched.

## [0.2.5] - 2026-12-04

### Fixed

- Say the clipboard bridge needs Windows PowerShell instead of failing silently on another host. Startup now probes `powershell.exe` once (`-NoProfile -Command "exit 0"`), caches the verdict, and only then starts clipboard polling. On macOS, Linux, or a Windows image with no `powershell.exe` on `PATH`, the bridge no longer starts a poll loop that can only fail: it shows `SW paste v0.2.5: clipboard needs Windows PowerShell` instead of claiming an active clipboard, gives up the focus/active claim, and notifies once with the reason. `/sw-paste:on` repeats that single notification instead of silently doing nothing.
- Route clipboard-path diagnostics through the same `log` sink as the recording source, so `PI_SUPERWHISPER_PASTE_DEBUG=1` explains a failed probe through `process.emitWarning` and never through stdout or stderr.
- Keep the `recording` source ungated: `PI_SUPERWHISPER_PASTE_SOURCE=recording` still starts on any platform, because reading Superwhisper's own files works where the clipboard does not.

The probe is injectable, so tests decide the verdict and never depend on the host platform.

## [0.2.4] - 2026-12-04

### Fixed

- End a truncated clipboard transcription on a code-point boundary. A clipboard text longer than `PI_SUPERWHISPER_PASTE_MAX_CHARS` that was cut between the two halves of an emoji no longer pastes a lone surrogate, so the character arrives intact (or is dropped whole) instead of showing a replacement character mid-dictation.
- Share one truncation rule between the clipboard and recording sources: the PowerShell clipboard probe and the JavaScript side of `readClipboardSnapshot` both step back one code unit when the last kept unit is a high surrogate, instead of two divergent raw slices.
- Normalize `PI_SUPERWHISPER_PASTE_MAX_CHARS` to a whole number of UTF-16 code units before either truncation path sees it. A fractional limit (`4.5`) made PowerShell round the `Substring` index and length, so the clipboard probe read the low half of a surrogate pair instead of the high one and handed back a lone high surrogate that the paste path passed straight through. The limit is floored now (a value below `1` keeps the `8000` default), so the probe and the JavaScript helper share one integer limit.

## [0.2.3] - 2026-12-03

### Fixed

- End a truncated recording transcription on a code-point boundary. A transcription longer than `PI_SUPERWHISPER_PASTE_MAX_CHARS` that was cut between the two halves of an emoji no longer pastes a lone surrogate, so the character arrives intact (or is dropped whole) instead of showing a replacement character mid-dictation.
- Report `clipboard read failed` in the Pi status line when the PowerShell clipboard read fails, instead of keeping the last successful paste summary; an empty clipboard still stays silent, and a later successful read (same or empty text) clears the failure summary without re-pasting.
- Fall back to the default 800 ms clipboard polling interval when the configured delay is outside Node's timer range, instead of polling every 1 ms.

## [0.2.2] - 2026-11-17

### Changed

- Move the Pi SDK dev/test devDependency pins to `1.5.2` (`@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`). Public peer ranges stay `*`.
- Read the expected Pi SDK version from `package.json` devDependencies in the smoke contract (`expectedSdkVersions()`) instead of hardcoding it, so a deliberate dependency bump no longer breaks `npm run smoke:pi` with a stale expected version.
- Document the Pi SDK 1.5.2 pins in `docs/pi-sdk-compatibility.md`.

## [0.2.1] - 2026-11-08

### Changed

- Pin the Pi SDK dev/test dependencies to `1.5.0` (`@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`) and update the lockfile deliberately. Public peer ranges stay `*`.
- Verify the extension against an actual Pi 1.5.0 host with the five-case behavioral smoke contract (`pi-sdk-behavior-v2`), including reload and the native Windows shell boundary.
- Document the Pi SDK 1.5.0 migration findings for downstream work in `docs/pi-sdk-compatibility.md`.

## [0.2.0] - 2026-11-02

### Added

- `recording` source: reads transcriptions from Superwhisper's own recordings folder, so dictation works in terminals whose UI Automation tree is empty (such as Herdr's GPUI window) where Superwhisper's paste finds no target.
- `PI_SUPERWHISPER_PASTE_SOURCE` to select `clipboard`, `recording`, or `auto`. The default is `clipboard`; `recording` opts into reading Superwhisper's recordings folder, while `auto` retains automatic selection.
- `PI_SUPERWHISPER_PASTE_RECORDINGS_DIR` and `PI_SUPERWHISPER_HERDR_BIN` overrides.
- Focus gating for the recording source: under Herdr the focused pane is compared against `HC_TERMINAL_ID`, so one dictation no longer lands in every open session.

### Changed

- Status text now names the active source.
- The default source is the original clipboard workflow: even with a Superwhisper recordings folder present, `recording` stays opt-in.

## [0.1.27] - 2026-10-24

### Changed

- Consolidate guarded Pi UI access for callbacks and editor reads.

## [0.1.26] - 2026-10-16

### Changed

- Pin Pi SDK dev/test dependencies to 1.2.0 and verify the extension against the actual Pi host.

## [0.1.25] - 2026-10-12

### Changed

- Pin Pi SDK dev/test dependencies to 1.1.0 and add actual-host compatibility smoke coverage.

## [0.1.24] - 2026-09-30

### Changed

- Update `@earendil-works/pi-*` dependencies to `0.99.1`.

## [0.1.23] - 2026-09-27

- chore: periodic patch bump after 7+ days without npm publish



All notable changes to this project will be documented in this file.

This project follows semantic versioning.
## [0.1.22] - 2026-09-28

- chore: periodic patch bump after 7+ days without npm publish
## [0.1.21] - 2026-09-28

- chore: periodic patch bump after 7+ days without npm publish
## [0.1.20] - 2026-08-22

### Changed

- Support the TypeScript 7 compiler package by using Node's built-in type stripping in runtime-loading regression tests.
## [0.1.19] - 2026-08-04

### Changed

- Bump package version for the Discord release webhook verification.
- Align README pinned npm install example with `package.json` (#38).
- Add dotfield.xyz Discord community badge to README.
## [0.1.18] - 2026-07-21

### Changed

- Bump package version and align extension status version constant with `package.json`.
## [0.1.17] - 2026-07-04

### Changed

- Add Buy Me a Coffee sponsor button to README and native GitHub funding link via `.github/FUNDING.yml`.

### Fixed

- Align `EXTENSION_VERSION` in the extension with `package.json` so Pi status text no longer reports a stale build during debugging (#35).
## [0.1.16] - 2026-06-27

### Changed

- Align README with the current Pi extension template structure while preserving Windows install guidance and behavior notes.
## [0.1.15] - 2026-06-05

### Changed

- Remove stale template-maintenance docs (`github-template.md`, `repository-settings.md`, `typescript.md`) from the published package.
## [0.1.14] - 2026-06-05

### Changed

- Re-add `Code` / `Cursor` host processes to the clipboard-owner denylist so editor-hosted clipboard updates are blocked again during debugging.
## [0.1.13] - 2026-06-05

### Fixed

- Remove `Code.exe` / `Cursor.exe` from the terminal-owner denylist so editor-hosted Superwhisper clipboard updates are not blocked just because Pi is running inside Code/Cursor.
## [0.1.12] - 2026-06-05

### Changed

- Add an explicit `v0.1.12` marker to the status text so stale package loads are visible during live debugging.
## [0.1.11] - 2026-06-05

### Fixed

- Broaden the terminal clipboard-owner denylist with `OpenConsole` / explicit `.exe` variants.
- Surface the last clipboard decision in the Pi status text (`blocked ...`, `... via ...`) so real-machine owner mismatches can be diagnosed quickly.
## [0.1.10] - 2026-06-05

### Fixed

- Fix the Windows PowerShell clipboard-owner probe script so the owner-aware bridge works in real Pi sessions instead of failing on multiline `Add-Type` syntax.
## [0.1.9] - 2026-06-05

### Fixed

- Replace the strict Superwhisper owner allowlist with a terminal-owner denylist so unknown Superwhisper owner names still auto-paste while terminal/CLI clipboard owners stay blocked.
## [0.1.8] - 2026-06-05

### Fixed

- Filter clipboard updates by clipboard-owner process so Pi auto-pastes only when the clipboard owner looks like Superwhisper.
- Keep local terminal copy suppression as a fallback for forwarded copy shortcuts while blocking mouse/right-click terminal copies via owner filtering.
## [0.1.7] - 2026-06-05

### Fixed

- Suppress auto-paste for a short window after local terminal copy shortcuts so copying inside the active CLI no longer pastes into Pi.
- Refresh the clipboard baseline after local copy intent so the bridge keeps waiting for the next Superwhisper clipboard update.
## [0.1.6] - 2026-06-04

### Changed

- Added `version:check` PR guard support: package script + `scripts/check-version-bump.mjs`.
- Added CI verification that publishable changes must bump `package.json` and update `CHANGELOG.md` in the same PR.

### Fixed

- Truncate clipboard text in PowerShell before writing stdout so huge clipboards no longer exceed Node `maxBuffer` on extension load.
- Treat clipboard read failures (including `maxBuffer`) as empty reads so `session_start` never surfaces as an extension error.
## [0.1.5] - 2026-06-03
## [0.1.4] - 2026-06-03

### Changed

- Clarify that `pi-superwhisper-paste` is the Windows clipboard-based package.
- Point users to `@superwhisper/pi` only for the official deeplink/macOS flow.
- Update npm package metadata to match the revived Windows-focused positioning.
## [0.1.3] - 2026-06-03

### Changed

- Mark the package as archived in README and `package.json` description.
- Point new installs to the official Superwhisper Pi extension: `pi install npm:@superwhisper/pi`.
## [0.1.2] - 2026-06-01

### Fixed

- Register `/sw-paste:on` and `/sw-paste:off` as Pi slash commands so they appear in command autocomplete.

### Changed

- Clarify that the Superwhisper paste controls are slash-autocomplete commands.
## [0.1.1] - 2026-05-31

### Added

- Add automatic GitHub release creation for version bumps on `main`.
- Add manual and release-published npm publish entrypoints for Trusted Publishing.

### Changed

- Align CI and publish workflows with the maintained Pi OSS release pattern.
- Skip npm publish when the exact package version is already published.
## [0.1.0] - 2026-05-30

### Added

- Initial Superwhisper paste bridge extension for Pi on Windows.
- Default-on clipboard watcher with `/sw-paste:on` and `/sw-paste:off` controls.
- CI and npm Trusted Publishing workflow from the Pi extension template.
## Unreleased

