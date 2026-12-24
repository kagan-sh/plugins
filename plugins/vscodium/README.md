<h3 align="center">
  <img src="docs/assets/logo.svg" width="80" alt="VSCodium" /><br />
  VSCodium
</h3>

<p align="center">A VSCodium editor in kagan's right panel</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Guide</a> · <a href="https://kagan.sh">kagan.sh</a>
</p>

<p align="center">
  <img src="docs/assets/demo.gif" alt="VSCodium in kagan" width="900" />
</p>

---

VSCodium is a plugin for [kagan](https://kagan.sh). It shows a VSCodium editor in the right panel and gives the agent one tool, `editor_open`. The panel follows the thread on screen. One editor server serves the whole app.

## Install

Run this command:

```bash
kg plugin install kagan-sh/vscodium
```

Nothing else to install: the plugin downloads its own VSCodium on first start.

Approve these powers:

| Power | Why |
| --- | --- |
| Downloads from `github.com`, `objects.githubusercontent.com` and `release-assets.githubusercontent.com` (up to 300 MB each) | Fetches the pinned VSCodium release. Each file is checked against its SHA-256 before it is unpacked. |
| Runs `tar` | Unpacks the downloaded editor into the plugin's data folder. |
| Runs the bundled launcher from the plugin's data folder | Checks the installed editor's version when that record is missing or after a start that does not end in a running editor. |
| Keeps the bundled launcher from the plugin's data folder running while kagan is open (ports 47321 to 47323) | Starts the editor server. The manifest grants one launcher per system. On Linux it also sets `ELECTRON_OZONE_PLATFORM_HINT=x11`. |
| Runs `realpath` | Finds where a file really is. Windows has no `realpath`. |
| Runs `git` | Lists the worktrees of your folders. |
| Talks to 127.0.0.1, ports 47321 to 47323 | Checks that the server is up. |
| Areas `process` and `threads` | Runs the helper programs and reads the folder of a thread. |

## Usage

| Step | Action |
| --- | --- |
| Open the panel | Click **VSCodium: open** in the thread header, add the VSCodium tab from `+` in the right sidebar, or run `VSCodium: open`. |
| Open with the keyboard | Run `VSCodium: open`, or bind a key to it in Settings. |
| Open another folder | Run `kg vscodium open [--environment <id>] [<folder>]`. |
| Change the folder | Select another thread. The panel shows that folder. |

The editor server runs while kagan is open and is shared by every thread. Closing the panel or switching threads does not stop it.

## For agents

`editor_open` opens a file and puts the cursor on a line and a column.

| Input | Value |
| --- | --- |
| `path` | A relative path inside the folder of the thread, or an absolute path inside a project or environment that the window lists. |
| `line` | Optional. A whole number, 1 or more. |
| `column` | Optional. It needs `line`. |

- The tool refuses a path outside those folders.
- On macOS and Linux, it also refuses a path that leaves them through a link.
- On Windows, the check keeps the path as written. The editor follows a link or junction inside the folder, so a file behind the link can open.
- If the thread is not on screen, the file opens when the panel is shown next. The plugin keeps one request per thread for 10 minutes.
- The tool answers with the file and the position that it opened.

## Platforms

| System | Supported | Notes |
| --- | --- | --- |
| macOS | Yes | The editor keeps its theme and window state on macOS 14 or later. |
| Linux | Yes | The editor starts with its default theme at each open. |
| Windows | Yes | The plugin reads a path as written. The editor follows a link or junction inside the folder, so a file behind it can open, and a missing folder opens empty. The editor starts with its default theme at each open. |

### Wayland

The panel starts `codium serve-web`, which is Electron. On a Wayland session where Electron cannot
open its display (Hyprland, for example) the start fails with "Failed to connect to Wayland display".
On Linux the plugin sets `ELECTRON_OZONE_PLATFORM_HINT=x11` for the editor itself, so it runs
through XWayland without anything set where kagan starts.

## Bundled editor

The plugin always runs its own downloaded VSCodium: one pinned VSCodium release (see `bundle.js` for
the version, per-platform downloads and SHA-256 digests). It lives in `codium/` inside the plugin's
data folder; the staged download is deleted after it is unpacked. The plugin remembers the checked
version and runs the installed launcher's own `--version` when that record is missing or after a
start that fails or times out. When the pinned version changes, the new archive extracts over the
existing `codium/` folder, so stale files from the old release can be left behind.

## Limits

The bundled download is about 200 MB and only ships for Linux, macOS and Windows on x64 and
arm64. Any other machine refuses with a message saying no bundled editor is available.

These need kagan core powers. [Limits](docs/limits.md) has the detail.

## Docs

- [Limits](docs/limits.md): what the plugin cannot do yet, and why.
- [Changelog](CHANGELOG.md)
- [Security](SECURITY.md)

## License

MIT
