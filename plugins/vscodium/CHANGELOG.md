# Changelog

## 0.9.1

- The editor starts again. Since 0.8.4 each start rewrote the editor's own 21 MB `workbench.js`,
  which is over kagan's 16 MiB limit for one call, so every start failed with "VSCodium did not
  start". The plugin no longer changes the editor's files.
- Image, audio and Markdown previews inside the editor stay blank, as before 0.8.4. The rewrite was
  meant to fix them and could not: the editor's own security policy refuses the address it used.

## 0.9.0

- The editor server keeps running while kagan is open, shared by every thread, including when
  the panel is closed or another thread is selected, so terminals, tasks and debug sessions keep
  running.
- Warm starts reuse the checked editor version and the patched workbench, skipping the launcher
  `--version` process and repeated multi-megabyte file reads. A start that does not end in a
  running editor, timeout included, checks the version again; a non-commit file in `serve-web` no
  longer blocks the patch record, and a cleared or refetched commit is patched again. Readiness
  polling starts at 100 ms and backs off to once a second.
- `editor_open` with an absolute path no longer spawns one `realpath` process per project,
  environment and worktree, dedupes shared environment lookups, skips git worktrees for paths
  inside a listed folder, asks the other folders again with the real path so links into them
  open, and keeps non-git and personal folders allowed.
- Pending off-screen opens prune in constant amortized time instead of scanning the whole map per
  request.
- The command has a header button; a key can be bound in Settings.
- The status page shows a state mark, separates the status line from monospaced output, anchors
  the card at a fixed top, puts Try again above output that shows in full while the page scrolls,
  keeps keyboard focus across Try again, and says what to do next when the page cannot reach the
  plugin.

## 0.8.3

- A sidecar that stops while the editor is open replaces the panel with the checked failure view
  and its Try again button instead of leaving the dead editor address in place.

## 0.8.2

- The connection token is in the plugin's private data folder, never on argv. The plugin no
  longer asks for a file mode that kagan's plugin file API ignores.
- Stopping the server removes the token file, covered by a test.

## 0.8.1

- The editor server reads its connection token from a file in the plugin data folder
  (`--connection-token-file`), not the command line, so other local users cannot read it from `ps`.
  The plugin writes a new token for each start and removes the file on stop.

## 0.8.0

- The editor server runs through kagan's sidecar power (`powers.sidecar`, `kagan/sidecar`), so
  kagan keeps the process tree and restarts a crashed server after 1 s and then 5 s, up to three
  crashes in ten minutes; after that the panel says so and Try again starts it. The four-hour
  retirement and the ten-minute process timeout are gone. Unload, reload, disable and quit stop
  the server.
- The **Editor** setting and the system VSCodium mode are removed: the plugin always downloads
  and runs its own pinned VSCodium. A machine with no bundle gets "No bundled VSCodium editor is
  available for this computer."
- When a crash restarts the server, the panel says "VSCodium stopped. Starting it again…" and
  reloads the editor when `/version` answers again. A failed server shows the crash notice from
  the host's output tail.

## 0.7.0

- The panel is a web panel with its own page under `ui/`: it shows the status and a Try again button,
  and loads the editor address when the server answers. The entry runs the job loop as an ES module
  with no native view imports, and the plugin requires kagan 0.27 or later.
- The bundled editor still downloads with its SHA-256 check and size cap, and runs `codium serve-web`
  through the process area as before.

## 0.6.0

- The plugin downloads its own VSCodium by default: one pinned release per platform, checked
  against its SHA-256 and unpacked into the plugin's data folder. No install step. The staged
  download is deleted after it is unpacked. The **Editor** setting switches back to the
  `codium` on your computer. Closes #4.
- On Linux the plugin sets `ELECTRON_OZONE_PLATFORM_HINT=x11` for the editor itself, so it runs
  through XWayland without anything set where kagan starts. The `codium` grant is narrowed from
  `"env": "inherit"` to that one variable.

## 0.5.0

- The panel names the wrong launcher: when a start ends and `codium --version` does not answer like the CLI, the failure says to put the VSCodium install's `bin/codium` on PATH. On Linux the tarball's top-level `codium` is the desktop app and ignores `serve-web`. A `codium` that does not exit, such as that desktop binary opening a window, is not named; the Linux timeout notice then says to close the window and add the install's `bin` folder. A slow `--version` that never answers is not treated as the desktop binary.
- A stopped editor shows its exit code and the last lines of its output (stderr, or stdout when stderr is empty), in the panel and in `kg plugin logs`. A start that ends during startup shows the same output, unless the panel names the wrong launcher instead. The log keeps the full output of a stopped server.
- The panel asks for your whole environment for `codium` (`"env": "inherit"` in `kagan.json`, which you approve at install), so `ELECTRON_OZONE_PLATFORM_HINT=x11` set where kagan starts reaches `codium serve-web`. A started program otherwise gets an allowlisted environment. The grant passes every variable kagan has to `codium`, its extensions included, so tokens in your environment and the AppImage's own variables (`APPDIR`, `APPIMAGE`) reach it too. The grant has no narrower form in kagan v0.22.1.
- The bundled editor is not in this release. kagan's plugin host caps a download at 8 MiB and runs only programs found on PATH. Issue #4 stays open.
- README and limits: the Linux Wayland hint `ELECTRON_OZONE_PLATFORM_HINT=x11`, the two host gaps, the Linux PATH step (the Shell Command action is macOS-only), and Windows launch not verified.

## 0.4.0

- The panel works on macOS, Linux and Windows. Windows has no `realpath`, so the plugin checks a path as written there, and the editor follows a link or junction inside a folder.
- The editor server stops after four hours. The panel starts the next server when you need it.
- The plugin no longer refuses to draw the page on a system other than macOS.
- The repository has a guide, a demo, a security policy and CI.

## 0.3.0

- The plugin is a set of focused modules, not one script.
- The panel shows the editor as soon as the server answers, even when the panel view changed.
- The editor opens at the line and the column that the tool asks for.
- The editor keeps its theme and window state across opens.

## 0.2.2

- The panel shows the editor as soon as the server answers, even when the panel view changed.

## 0.2.1

- The editor keeps its theme and window state across opens.

## 0.2.0

- The plugin shows VSCodium inside kagan's right panel. The panel follows its thread and shares one editor server.

## 0.1.0

- First release: the panel, the tool `editor_open`, and `kg vscodium open`.
