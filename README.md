<h3 align="center">
  <img src="docs/assets/logo.svg" width="80" alt="Canvas" /><br />
  Canvas
</h3>

<p align="center">A shared drawing canvas for kagan.</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Guide</a> · <a href="https://kagan.sh">kagan.sh</a>
</p>

<p align="center">
  <img src="docs/assets/demo.gif" alt="Canvas in kagan" width="900" />
</p>

---

Canvas is a [kagan](https://kagan.sh) plugin. It adds a drawing panel beside a thread. The panel holds boxes, arrows, lines, text and free lines. An agent reads the same drawing as text, and it draws on the canvas too. Each change shows in the panel at once.

## Install

```sh
kg plugin install git:https://github.com/kagan-sh/canvas@main
```

Approve **database**, **threads** and **clipboard write** in the window. Kagan enables the plugin. Needs kagan 0.27.0 or later.

Open the panel with **Canvas** in the thread header, or press ⌘⇧O (Ctrl+Shift+O on Windows and Linux).

The demo above is the real panel page with fixture data, not a screen capture.

To change the source, run `npm ci`, then `npm run check`. `main.js` and `ui/` are committed build output.

## Usage

| Key | Action |
| --- | --- |
| `V` or `1` | Select and move |
| `H` | Pan |
| `R` or `2` | Box |
| `A` or `5` | Arrow. Drag from a box to a box to connect them |
| `L` or `6` | Line |
| `P` or `7` | Free line |
| `T` or `8` | Text. Click a box or an arrow to add a label |
| `E` or `0` | Eraser |
| `Q` | Keep the tool after you draw |
| Shift while you draw | Square box, or an arrow in 15° steps |
| Double-click | Change the label, or add text on an empty canvas |
| Enter | Change the label of the selected element |
| Esc | End the text, clear the selection, go to Select |
| ⌘A | Select all. Then Delete clears the canvas |
| ⌘C, ⌘X, ⌘V | Copy, cut, paste at the pointer |
| ⌘D | Duplicate the selection |
| ⌘Z, ⌘⇧Z | Undo, redo |
| Arrow keys | Move the selection. Shift moves farther |
| Space + drag, wheel | Pan |
| ⌘ + wheel, ⌘+ / ⌘- | Zoom. ⌘0 resets it. Shift+1 fits the drawing |

On Windows and Linux, read ⌘ as Ctrl.

A box becomes taller when you type a long label, so the label always fits. An arrow from one box to another box stays with both boxes, and it goes around other boxes.

The menu at the top left switches the canvas, adds a canvas, resets a canvas or deletes a canvas.

**Send** at the bottom right puts your note and the command `kg canvas show <name>` into a thread. The drawing does not go with it, so a large drawing costs no tokens. Send does not press Enter. You press Enter.

## For agents

The plugin adds two tools:

| Tool | Job |
| --- | --- |
| `canvas_read` | Lists the canvases, or prints one canvas as one line per element |
| `canvas_edit` | Applies a list of changes, all or nothing, and returns the new ids and the lines that changed |

Two commands give the same text:

```sh
kg canvas list
kg canvas show <name>
```

The `canvas` skill teaches an agent to draw a readable diagram. Undo covers agent edits too. Each canvas keeps 25 steps.

## Platforms

| System | Result |
| --- | --- |
| macOS | Supported |
| Windows | Supported |
| Linux | Supported on X11. A Wayland-only session needs XWayland for the panel. **Copy as image** is off: kagan cannot put a PNG on the clipboard on Linux. The menu row names the two systems that have it. |

On kagan 0.27.0 or later, `kg ui snapshot` and `kg ui click` drive the panel, and `kg ui screenshot` includes it. The tests drive the built page in headless Chromium with `npm run test:ui`. CI runs the type check, the tests, the page test and `kg plugin check` on macOS, Windows and Linux.

## Docs

- [How the plugin is built](DESIGN.md): parts, powers and limits
- [Changelog](CHANGELOG.md)
- [Security](SECURITY.md)

## License

MIT
