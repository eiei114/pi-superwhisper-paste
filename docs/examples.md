# Examples

This package ships one Pi extension for Windows clipboard-based dictation.

## Local trial

Run Pi with this repo loaded as an extension:

```bash
pi -e .
```

The bridge is enabled by default. Dictate with Superwhisper and let it update the clipboard.

## Toggle commands

Run these commands inside Pi's input box:

```txt
/sw-paste:off
/sw-paste:on
```

## Environment variables

| Variable | Default | Purpose |
|---|---:|---|
| `PI_SUPERWHISPER_PASTE` | `on` | Set to `off`, `0`, `false`, or `no` to disable by default. |
| `PI_SUPERWHISPER_PASTE_SOURCE` | `clipboard` | Where transcriptions come from: `clipboard`, `recording`, or `auto`. `recording` opts into the recordings folder; `auto` uses it when present, else `clipboard`. |
| `PI_SUPERWHISPER_PASTE_RECORDINGS_DIR` | `%LOCALAPPDATA%\com.superwhisper.app\recordings` | Recordings folder read by the `recording` source. |
| `PI_SUPERWHISPER_PASTE_INTERVAL_MS` | `800` | Clipboard polling interval in milliseconds. Values outside Node's timer range (1 to 2,147,483,647 ms, inclusive) or invalid values fall back to 800 ms. |
| `PI_SUPERWHISPER_PASTE_MAX_CHARS` | `8000` | Maximum clipboard or recording text length to paste, in UTF-16 code units. A cut that would land inside an emoji drops that astral character whole, so the pasted text never ends in a lone surrogate. Fractional values are floored to a whole code unit (so `4.5` behaves as `4`); a value below `1` falls back to the `8000` default. |
| `PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS` | `1500` | Ignore clipboard changes briefly after local terminal copy shortcuts. |
| `PI_SUPERWHISPER_PASTE_OWNER_DENYLIST` | `windowsterminal, windows terminal, openconsole, wezterm, alacritty, mintty, conhost, cmd.exe, code, powershell, pwsh, bash, cursor, wsl (and .exe variants)` | Comma-separated clipboard owner process/path substrings blocked from auto-paste. |
| `PI_SUPERWHISPER_PASTE_DEBUG` | unset | Emit source diagnostics through `process.emitWarning`. Never writes to stdout/stderr, which would corrupt the TUI. |
| `PI_SUPERWHISPER_HERDR_BIN` | `%LOCALAPPDATA%\Programs\herdr-app\herdr-app.exe` | Herdr CLI used to read which pane is focused when the `recording` source runs under Herdr. |

## Sources

The bridge can read transcriptions two ways. `PI_SUPERWHISPER_PASTE_SOURCE` selects one;
`clipboard` is the default, while `recording` explicitly opts into reading the recordings folder.
Set it to `auto` to retain automatic source selection (`recording` when the folder exists,
otherwise `clipboard`). An unset, empty or unrecognised value resolves to `clipboard`, so a
blank setting never enables the recordings folder by accident.

**`clipboard`** — the original behaviour. Polls the Windows clipboard and pastes new text
whose owner is not a terminal process. This source needs `powershell.exe`: startup probes it
once, and on a host without it (macOS, Linux, or a Windows image with no `powershell.exe` on
`PATH`) the clipboard source reports `clipboard needs Windows PowerShell` once and starts no
polling, instead of showing a permanent `clipboard read failed` line.
`PI_SUPERWHISPER_PASTE_DEBUG=1` emits the failed probe through `process.emitWarning`.

**`recording`** — reads the files Superwhisper writes itself, at
`%LOCALAPPDATA%\com.superwhisper.app\recordings\<id>\meta.json`. Use it when Superwhisper's
own paste reaches ordinary apps but not your terminal. It needs neither the clipboard nor
`powershell.exe`, so it stays available on any platform (it simply finds no recordings folder
there and is never blocked by the clipboard probe).

Superwhisper pastes through Windows UI Automation to find an editable target. Herdr's GPUI
window (`Zed::Window`) exposes an empty automation tree — no children, no focused element — so
Superwhisper finds nothing to paste into and drops the transcription, even though its key
injection works fine. Reading the recording file sidesteps the clipboard and UI Automation
entirely.

Recording ids are timestamps, so ids present when the watcher starts are treated as history and
never replayed. Only the session holding focus receives the text: under Herdr the focused pane
is compared against `HC_TERMINAL_ID`, so a dictation does not land in every open session.

## Expected workflow

1. Start Pi with this extension installed or loaded.
2. Keep the Pi input box focused.
3. Dictate with Superwhisper.
4. Superwhisper writes the transcript to the clipboard (or, when the recording source is selected, to its recordings folder).
5. The extension inserts the new text into the Pi editor.

When multiple Pi tabs are open, only the tab that most recently had terminal focus or keyboard input should paste the new clipboard text.

The bridge does not wait for Pi's agent turn to become idle. If Pi is thinking, the active tab should still receive the next Superwhisper clipboard update.

When you copy text inside the active CLI, the bridge now suppresses auto-paste briefly and refreshes the clipboard baseline so the copied text is not inserted into Pi.

The bridge also inspects the Windows clipboard owner and blocks auto-paste when the owner looks like a terminal/CLI app.
