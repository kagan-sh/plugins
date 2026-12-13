# Limits

This page lists what the plugin cannot do and why. Some limits come from kagan's plugin API, and
some come from the editor.

## Editor

The agent tool `editor_open` opens a file at a line and a column. The agent cannot select text,
read the editor, run editor commands, or press keys. A kagan panel gives a plugin no channel to
the page, so the plugin cannot send commands to the editor.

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

The plugin's own **Editor** setting picks which VSCodium runs: `bundled` (the default) downloads
the pinned release into the plugin's data folder, `system` runs the `codium` on your PATH.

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

The plugin starts one `codium serve-web` process for the whole app. Every thread shares it. The
process stops after four hours, and the panel starts a new one when you need it. When you quit
kagan or turn the plugin off, the process stops at the same time.

The plugin starts the server with `--accept-server-license-terms`. Read the VSCodium license terms
before you approve the plugin.

With the default **Editor** setting, that `codium` is the bundled release, not your install: the
first start downloads one pinned archive (about 200 MB) from the VSCodium GitHub release, checks
its SHA-256, unpacks it into `codium/` inside the plugin's data folder, and deletes the staged
archive. The download needs kagan 0.24 or later; on an older kagan the plugin does not install.
Bundles ship for Linux, macOS and Windows on x64 and arm64; any other platform or architecture
refuses, and the panel names the **Editor** setting to switch to `system`. When the pinned
version changes, the new archive extracts over the existing `codium/` folder, so stale files
from the old release can be left behind.

Not verified on Windows. kagan starts `codium` with `Command::new` on the full path to `codium.cmd`. Rust still runs `.cmd` files (rust-lang/rust#123728 was closed as not planned), but it refuses arguments that contain shell metacharacters. Whether a correct install starts is untested.

## Remote hosts

The editor runs on the computer that runs kagan. The panel does not connect to an editor on
another computer.
