# Changelog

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
