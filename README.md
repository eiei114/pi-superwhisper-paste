# Pi Superwhisper Paste

[![Join dotfield.xyz on Discord](https://img.shields.io/badge/Join%20dotfield.xyz%20on%20Discord-5865F2?logo=discord&logoColor=white)](https://discord.gg/4945dXZVW5)

[![CI](https://github.com/eiei114/pi-superwhisper-paste/actions/workflows/ci.yml/badge.svg)](https://github.com/eiei114/pi-superwhisper-paste/actions/workflows/ci.yml)
[![Publish](https://github.com/eiei114/pi-superwhisper-paste/actions/workflows/publish.yml/badge.svg)](https://github.com/eiei114/pi-superwhisper-paste/actions/workflows/publish.yml)
[![npm version](https://img.shields.io/npm/v/pi-superwhisper-paste.svg)](https://www.npmjs.com/package/pi-superwhisper-paste)
[![npm downloads](https://img.shields.io/npm/dm/pi-superwhisper-paste.svg)](https://www.npmjs.com/package/pi-superwhisper-paste)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Pi package](https://img.shields.io/badge/pi-package-purple.svg)](https://pi.dev/packages)
[![Trusted Publishing](https://img.shields.io/badge/npm-Trusted%20Publishing-blue.svg)](docs/release.md)
<a href="https://buymeacoffee.com/ekawano114m"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" width="217" height="60"></a>

> Windows-focused Pi bridge that pastes Superwhisper clipboard output into Pi's TUI editor.

## What this is

Superwhisper can paste dictated text into normal Windows apps, but terminal TUIs can be a rough edge. In the original case, dictation worked in Notepad and PowerShell, and Typeless worked in Pi, but Superwhisper's automatic paste did not reliably reach Pi's TUI editor without a manual `Ctrl+V`.

This package bridges that gap from the Pi side: it watches the Windows clipboard, detects new Superwhisper output, and inserts it into the active Pi editor with Pi's extension API.

The official Superwhisper Pi package (`@superwhisper/pi`) targets the deeplink/macOS flow. If you need the clipboard-based Windows workaround, use this package.

## Features

- Default-on after the extension loads.
- Slash commands: `/sw-paste:on` and `/sw-paste:off`.
- Two transcription sources: clipboard polling (original) and Superwhisper's own recording files.
- Windows clipboard polling with active-tab gating.
- A single startup probe for `powershell.exe`: the clipboard source starts no polling on a host without it and reports the requirement once, instead of polling a read that cannot succeed.
- Brief copy-suppression window so local terminal copy actions do not get auto-pasted back into Pi.
- Clipboard-owner filtering so terminal/CLI-owned clipboard updates stay blocked by default.
- Focus gating, so a dictation lands only in the focused Pi session.
- Truncation on a code-point boundary: a dictation longer than `PI_SUPERWHISPER_PASTE_MAX_CHARS` ends without a lone surrogate, so an emoji at the cut is kept whole or dropped whole instead of pasting a replacement glyph. The limit is a whole number of code units; a fractional value is floored to the nearest whole unit before it reaches either truncation path.

### Windows PowerShell requirement

The `clipboard` source reads the clipboard through `powershell.exe`. Startup probes for it once, so on macOS, Linux, or a Windows image without `powershell.exe` on `PATH` the clipboard source starts no polling and says so instead of polling a read that can never succeed: the status line reads `SW paste v<version>: clipboard needs Windows PowerShell` (for example `SW paste v0.2.10: clipboard needs Windows PowerShell`), one warning names the requirement, and `/sw-paste:on` repeats that warning rather than silently doing nothing. That probe gates the clipboard source only. The `recording` source reads Superwhisper's own files, needs no `powershell.exe`, and therefore still starts on any platform, so `PI_SUPERWHISPER_PASTE_SOURCE=recording` stays available on every host.

## When the clipboard path is not enough

Superwhisper pastes through Windows UI Automation to find an editable target. Some terminal
hosts expose no automation tree at all — Herdr's GPUI window (`Zed::Window`) reports zero
children and no focused element — so Superwhisper finds nothing to paste into and drops the
transcription, even though its key injection works fine.

The `recording` source handles that case: Superwhisper writes every transcription to
`%LOCALAPPDATA%\com.superwhisper.app\recordings\<id>\meta.json` before it tries to paste, so
reading the file needs neither the clipboard nor UI Automation.

The default `PI_SUPERWHISPER_PASTE_SOURCE=clipboard` keeps the original clipboard workflow.
Opt into reading those files with `PI_SUPERWHISPER_PASTE_SOURCE=recording`; `auto` is also
available to select recordings when the folder exists and otherwise fall back to clipboard.
See `docs/examples.md`.

## Install

Install the published npm package with Pi:

```bash
pi install npm:pi-superwhisper-paste
```

Pin a specific version when you want reproducible installs:

```bash
pi install npm:pi-superwhisper-paste@0.2.10
```

Install into the current project instead of your user Pi settings:

```bash
pi install npm:pi-superwhisper-paste -l
```

Or install from GitHub:

```bash
pi install git:github.com/eiei114/pi-superwhisper-paste
```

Try it without permanently installing:

```bash
pi -e npm:pi-superwhisper-paste
```

### Official Superwhisper package

If you are using the official Superwhisper Pi integration instead:

```bash
pi install npm:@superwhisper/pi
```

Docs: https://superwhisper.com/pi

## Quick start

After install, start Pi and dictate with Superwhisper. By default, the bridge auto-pastes new Superwhisper clipboard output into the active Pi editor. Set `PI_SUPERWHISPER_PASTE_SOURCE=recording` to opt into reading transcriptions from Superwhisper's recordings folder, or set it to `auto` to select recordings when that folder exists and otherwise use the clipboard.

Toggle the bridge at runtime:

```txt
/sw-paste:off
/sw-paste:on
```

Try this package locally from a clone:

```bash
pi -e .
```

## Package contents

| Path | Purpose |
|---|---|
| `extensions/index.ts` | Pi TypeScript extension entrypoint |
| `docs/examples.md` | Usage examples |
| `docs/release.md` | Trusted Publishing release flow |
| `docs/template-checklist.md` | Maintainer template checklist |
| `CHANGELOG.md` | Version history |
| `LICENSE` | MIT license |

## Development

```bash
npm install
npm run ci
```

## Release

This package is set up for npm Trusted Publishing, so no `NPM_TOKEN` is required.

```bash
npm version patch
git push
```

See [`docs/release.md`](docs/release.md) for setup details.

## Security

Pi packages can execute code with your local permissions. Review extensions before installing third-party packages.

For vulnerability reporting, see [`SECURITY.md`](SECURITY.md).

## Links

- npm: https://www.npmjs.com/package/pi-superwhisper-paste
- GitHub: https://github.com/eiei114/pi-superwhisper-paste
- Issues: https://github.com/eiei114/pi-superwhisper-paste/issues
- Official Superwhisper Pi package: https://superwhisper.com/pi — `@superwhisper/pi` on npm (`pi install npm:@superwhisper/pi`)

## License

MIT
