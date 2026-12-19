# Changelog

## 1.1.1 (2026-12-18)

### Fixed

- The Canvas command uses ⌘⇧O (Ctrl+Shift+O on Windows and Linux), a free key, because kagan's Pin action already takes ⌘⇧D.
- Send puts a full stop between your note and the canvas command when your note has no end punctuation.
- An unexpected stop in the plugin's job or context loop now writes the reason to the plugin log.

## 1.1.0 (2026-12-17)

### Changed

- Runs on kagan 0.27.0 or later and the web plugin model: the entry is an ES module job loop with no native view imports.
- Send pastes the share note as one line, as kagan's paste call requires.
- The panel follows host theme changes without a one-second timer.
- A copied selection carries a new tag in the clipboard text. A clip copied before this version does not paste.
- The image copy says where kagan cannot put a PNG on the clipboard. On Linux, the menu row is off and names macOS and Windows. The README and `DESIGN.md` give the reason.
- The panel's CSS comes from the panel's own files. A word in the README cannot change the bundle.
- CI: the type check, the tests, the page test and `kg plugin check` run on macOS, Windows and Linux. The check fails when `main.js` or `ui/` does not match its source.
- The comparison note with another product is gone. `DESIGN.md` replaces `PORT.md` and describes the plugin in kagan's own words.

### Removed

- Exports that nothing imported.

## 1.0.0

- A drawing panel beside a thread: boxes, arrows, lines, text and free lines, with undo and named canvases.
- The agent tools `canvas_read` and `canvas_edit`, the `kg canvas` commands, and the `canvas` skill.
- Send: the note and the canvas name go into a thread, without Enter.
- Copy as image, on macOS and Windows.

## 0.1.6

- The earlier canvas format. Drawings from this version open as they were.
