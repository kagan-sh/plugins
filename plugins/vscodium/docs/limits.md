# Limits

This page lists what the plugin cannot do and why. Some limits come from kagan's plugin API, and
some come from the editor.

## Editor

The agent tool `editor_open` opens a file at a line and a column. The agent cannot select text,
read the editor, run editor commands, or press keys. A kagan panel gives a plugin no channel to
the page, so the plugin cannot send commands to the editor.

The editor starts with kagan's fixed environment allowlist: `HOME`, `USERPROFILE`, `APPDATA`,
`LOCALAPPDATA`, `XDG_*`, `LANG`, `TERM` and the login-shell `PATH`; `SSH_AUTH_SOCK`, `GH_*`,
`KG_*` and `KAGAN_*` are not passed. On Linux the plugin adds `ELECTRON_OZONE_PLATFORM_HINT=x11`.

## Folders and panels

The panel shows one folder at a time. A switch to the folder of another thread loads the page
again. This plugin declares one right panel and one editor. A second editor would be a second tab
and a second page.

An explicit folder stays on screen until you select another thread. Use `kg vscodium open` for a
folder that is not the thread on screen.

## Other plugins

This plugin exports no call that opens a file. Another plugin can reach only a plugin's exports,
not its tools, so nothing else can put a file in this panel.

## Editor settings

The plugin does not change the settings of the editor. The panel shows your VSCodium server with
your own settings. A plugin cannot supply default settings.

## Page data

The editor keeps its theme and its window state across opens on macOS 14 or later. On Windows and
Linux, kagan ignores the page store and the page stays private, so the editor starts with its
default theme at each open.

## Paths

A relative path opens only inside the folder of the thread. An absolute path also opens inside
another project or environment that the window lists, or a git worktree of one.

On macOS and Linux, the plugin runs `realpath` and refuses a path that leaves those folders through
a link. Windows has no `realpath`, so there the plugin checks the path as written:

- The editor follows a link or junction inside the folder. A file behind the link can open, even
  when its real location is outside the folder.
- A missing file or folder opens as an empty editor.
- `kg vscodium open` takes a folder as written and cannot check that it exists.

## Server

The plugin keeps one `codium serve-web` running while kagan is open, shared by every thread.
Closing the panel or switching to a thread without one does not stop it, so terminals, tasks and
debug sessions keep running, and its memory stays in use until kagan quits. If it stops on its own,
kagan starts it again, up to three times in ten minutes; after that the panel says so and Try again
starts it. It also stops when you quit kagan, or turn off or reload the plugin. The plugin always
runs its own downloaded VSCodium and never one installed on your computer.

The plugin starts the server with `--accept-server-license-terms`. Read the VSCodium license terms
before you approve the plugin.

On first start the plugin downloads one pinned archive (about 200 MB) from the VSCodium GitHub
release, checks its SHA-256, unpacks it into `codium/` inside the plugin's data folder, and deletes
the staged archive. The download needs kagan 0.27 or later; on an older kagan the plugin does not
install. Bundles ship for Linux, macOS and Windows on x64 and arm64; any other platform or
architecture refuses with a message saying no bundled editor is available for that computer. When
the pinned version changes, the new archive extracts over the existing `codium/` folder, so stale
files from the old release can be left behind.

kagan starts `codium.cmd` on the full path. Rust still runs `.cmd` files (rust-lang/rust#123728 was closed as not planned), but it refuses arguments that contain shell metacharacters. Whether a correct install starts is untested.

## Remote hosts

The editor runs on the computer that runs kagan. The panel does not connect to an editor on
another computer.
