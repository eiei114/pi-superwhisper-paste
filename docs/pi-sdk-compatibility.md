# Pi SDK 1.7.0 compatibility

`pi-superwhisper-paste` is verified against the frozen Pi SDK wave:

- `@earendil-works/pi-agent-core`: `1.7.0`
- `@earendil-works/pi-ai`: `1.7.0`
- `@earendil-works/pi-coding-agent`: `1.7.0`
- `@earendil-works/pi-tui`: `1.7.0`

These are exact dev/test pins. Public peer dependency ranges stay `*`, so a
host Pi of another version is not blocked by the published package; only the
installed development host the smoke runs against is pinned. The expected
version used by the smoke and its assertions is read from `package.json`
`devDependencies` (`expectedSdkVersions()` in
`scripts/pi-sdk-smoke-contract.mjs`), so bumping the pin does not require a
second edit to the contract script.

## What this package uses from the SDK

The extension surface is small and deliberately stays inside the stable
extension API:

- `ExtensionAPI.registerCommand()` for `sw-paste:on` and `sw-paste:off`
- `ExtensionAPI.on()` for `session_start`, `session_shutdown` and `input`
- `ctx.ui.setStatus()`, `ctx.ui.notify()`, `ctx.ui.onTerminalInput()`,
  `ctx.ui.pasteToEditor()` and `ctx.ui.getEditorText()`
- `ctx.hasUI` to skip clipboard polling when no editor is attached
- the `input` handler returning `{ action: "continue" }` or `{ action: "handled" }`

All of these behave the same on 1.7.0; the `pi-sdk-behavior-v2` smoke below
(`extension_load`, `happy_path`, `error_path`, `reload_cleanup`, `host_shell`)
observes every one of these surfaces against a real 1.7.0 Pi host. The package
registers no tools, so tool schema changes do not reach it (see the schema note
below for completeness).

## Breaking changes the 1.7.0 wave carries

1.7.0 is a feature wave (terminal session resume, codemode image generation,
GitHub Copilot prompt caching) whose one declared breaking change is the
removal of install telemetry. The breaking changes from 1.6.x stay in effect, so
all three are checked against what this package actually touches.

### 1.7.0: install telemetry removed

Pi 1.7.0 removes install telemetry reporting (`/api/report-install`), the
`enableInstallTelemetry` setting with its
`SettingsManager.getEnableInstallTelemetry()` / `setEnableInstallTelemetry()`
accessors, and the `PI_TELEMETRY` environment variable.

This package reads none of them. A search of `extensions/`, `scripts/` and
`tests/` at the verified revision finds no occurrence of `telemetry`,
`PI_TELEMETRY`, `report-install` or `SettingsManager`, and the extension sets no
host environment variables beyond its own documented `PI_SUPERWHISPER_PASTE*`
family, so nothing here can depend on the removed reporting.

### 1.6.1: transcript notice settings

Pi 1.6.1 replaced the single `showCacheMissNotices` setting with
`notices.cacheMisses`, `notices.cacheWarming`, `notices.compactionCosts` and
`notices.reasoningDrops`, and removed its `SettingsManager` getter and setter.
This package never reads Pi settings, so no migration applies.

### 1.6.0: extension render output

Pi SDK 1.6.0 makes component `render()` return `readonly string[]`, and
`Container` now returns the same cached array while its children are unchanged.
Extensions that mutated render output in place (including `super.render()` in a
`Container` subclass or an embedded component's output) must copy it first.

This package registers no components and never touches that path. Search of
`extensions/index.ts` and `extensions/recording-source.ts` at the verified
revision finds no occurrence of `render`, `Container`, `Component`,
`setWidget`, `registerComponent` or `customComponent`; the extension only uses
`registerCommand`, `on(session_start|session_shutdown|input)`, the `ctx.ui`
status/notify/terminal-input/editor-text functions and `ctx.hasUI`. The committed
`docs/verification/pi-sdk-smoke.json` run on the same 1.7.0 host passes all five
cases with `unhandled_errors: 0`, which is the observed evidence that none of
these three changes reaches this package.

## 1.7.0 changes that reach the paste path

- `ctx.ui.pasteToEditor()` and `ctx.ui.setEditorText()` no longer skip the editor
  repaint when they are called outside terminal input handling (pi #12295, fixed
  in 1.6.1 and contained in 1.7.0). That is how this package pastes: the
  clipboard poll runs from a timer rather than from an input handler, so a paste
  now repaints the editor instead of waiting for the next keypress. The committed
  smoke does not exercise a live paste (see the boundary of the claim below), so
  this is an upstream fix the verified wave contains, not a new claim about the
  clipboard path.
- `--agent-dir <dir>` is the command-line form of `PI_CODING_AGENT_DIR` added in
  1.7.0. The smoke keeps launching the host with the environment variable, which
  1.7.0 still supports, so the harness needs no change.

## 1.5.x notes that still matter downstream

Reused from the verified `pi-extension-template` baseline (DOT-3243 / PR #141),
adapted to what this package actually touches:

- Tool argument validation moved to `@earendil-works/pi-schema`; TypeBox schemas
  are JSON Schema and keep working, but TypeBox-only features (`Type.Refine()`,
  `Type.BigInt()`, `Type.Undefined()`, `Type.Void()`, codecs, `Format.Set()`
  formats) no longer apply to tool arguments. Check such constraints in
  `execute()`. **This package registers no tools, so nothing to migrate.**
- The published `@earendil-works/pi-ai` no longer re-exports TypeBox, and its
  `StringEnum` is typed as a pi-schema `Schema<T>`. **This package imports
  `Type`-free code only** — no TypeBox or `StringEnum` usage — so no cast is
  needed. A package that builds tool schemas must import `Type`/`Static` from
  `typebox` and wrap `StringEnum` as `Type.Unsafe<T>(StringEnum(...))`.
- `pi-coding-agent` 1.5.x through 1.7.0 pin `typebox` to exactly `1.3.27`. This
  package does not depend on `typebox` directly, so the lockfile keeps a single
  copy (verified `typebox@1.3.27` in the resolved `1.7.0` tree).
- `before_agent_start` is a `messageType` union (`user` with `prompt`/`images`,
  `custom` with `message`) since 1.2.0. **This package does not handle
  `before_agent_start`**, so no migration is required.
- `ctx.isIdle()` is false during startup handlers and `sendUserMessage()`
  requires `deliverAs` in that window. This package awaits
  `session_start` work but never calls either method.

No SDK API this package uses is removed or changes shape in the 1.7.0 wave; the
update is a dev/test pin plus verification, not a code migration.

## Runtime verification

`npm run smoke:pi` loads the extension in the actual locally pinned Pi host.
`npm run ci` runs that harness as part of the required pipeline. The committed
result is `docs/verification/pi-sdk-smoke.json` with
`verification_contract=pi-sdk-behavior-v2`.

The harness asserts, against a real Pi process rather than a mocked import:

1. `extension_load` — real `get_commands` lists both extension commands.
2. `happy_path` — `/sw-paste:off` returns `disposition: "handled"` and emits
   the "Superwhisper paste bridge: disabled" notification.
3. `error_path` — malformed RPC input returns `success: false` with an
   observed parse error.
4. `reload_cleanup` — a second, separate Pi process re-registers both commands,
   handles the feature command, and exits zero without unhandled or shutdown
   errors. Reload assertions read the second process only.
5. `host_shell` — the native host shell boundary launches the pinned Pi CLI
   with `--no-extensions --version` and must print exactly the pinned SDK
   version (`1.7.0`, read from `package.json`) with exit code 0. The shell is
   platform-specific:
   - Windows (`win32`): `System32\WindowsPowerShell\v1.0\powershell.exe`
     (Windows PowerShell 5.1), run with `-NoProfile -NonInteractive`.
   - Other platforms: `/bin/sh -c`, which is the branch exercised on Linux and
     macOS.

The harness resolves the CLI from the installed SDK manifest, checks all four
installed versions against the exact pins, and uses an isolated temporary agent
directory (`PI_CODING_AGENT_DIR`) so global Pi settings are untouched.

### Platform coverage of `host_shell`

The `host_shell` case picks its shell from `process.platform`, so which shell is
actually verified depends on where the harness runs:

- Required `CI` (`.github/workflows/ci.yml`) runs on `ubuntu-latest`, so routine
  CI exercises only the `/bin/sh` boundary. It never launches PowerShell.
- Windows PowerShell 5.1 is exercised only by a local Windows run.
- The committed `docs/verification/pi-sdk-smoke.json` records `platform: win32`
  and the `native_shell_boundary` observation from that PowerShell run
  (`output: "1.7.0"`, `exit_code: 0`).

Both platforms assert the same contract — the real CLI prints exactly the pinned
version — but a green Ubuntu CI run is not evidence that the PowerShell boundary
works, and vice versa. The same split applies to the rest of this document: the
committed report is Windows evidence, while CI evidence is Linux evidence.

### Boundary of the claim

- Model inference is **not** exercised: `--offline` plus `/sw-paste:off` makes
  the feature path deterministic, so no paid model request happens.
- The clipboard is **not** read or written: the smoke runs with
  `PI_SUPERWHISPER_PASTE=off`, so the user's shared clipboard is not touched.
  This smoke therefore does not claim live clipboard or recording insertion;
  that path is covered by the unit/regression tests in `tests/` and by the
  manual usage documented in `README.md`.
- The Pi extension loader, host process, RPC handling, extension lifecycle and
  feature response are real, not mocked. `tests/pi-sdk-smoke-contract.test.mjs`
  additionally proves the assertions fail on deliberately missing or malformed
  responses, so the contract cannot pass on an empty harness.
