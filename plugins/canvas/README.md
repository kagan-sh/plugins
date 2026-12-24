<h3 align="center">
  <img src="docs/assets/logo.svg" width="80" alt="Canvas" /><br />
  Canvas V2
</h3>

<p align="center">A free-form canvas for you and your agents, in kagan.</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Guide</a> · <a href="https://kagan.sh">kagan.sh</a>
</p>

<p align="center">
  <img src="docs/assets/demo.gif" alt="Canvas in kagan" width="900" />
</p>

---

Canvas is a [kagan](https://kagan.sh) plugin. It adds one free plane beside a thread. An agent puts cards, charts, diagrams and whole HTML pages on it. You draw, write sticky notes and answer questions on top. The agent reads your marks as text, with the card each one is on. Each change shows in the panel at once.

## Install

```sh
kg plugin install git:https://github.com/kagan-sh/plugins@main --plugin plugins/canvas
```

Approve **chat**, **database**, **threads**, **clipboard write** and the **Canvas** line in the activity strip in the window. Kagan enables the plugin. Needs kagan 0.27.0 or later.

Open the panel with **Canvas V2** in the thread header, or press ⌘⇧O (Ctrl+Shift+O on Windows and Linux).

The demo above is the real panel page with fixture data, not a screen capture. It shows version 1.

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
| `N` or `9` | Sticky note |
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
| `]`, `[` | Next and previous step of a story |
| Space + drag, wheel | Pan |
| ⌘ + wheel, ⌘+ / ⌘- | Zoom. ⌘0 resets it. Shift+1 fits the drawing |

On Windows and Linux, read ⌘ as Ctrl.

A box becomes taller when you type a long label, so the label always fits. An arrow from one box to another box stays with both boxes, and it goes around other boxes.

A card or a visual is as tall as its content. When it grows, the items under it move down. A note or a line that you draw on it moves with it. With the Select tool, its buttons and fields work. With a drawing tool, it is paper.

A button in a visual tells the agent that drew it. When an agent asks a question, the panel says so. Press that line to go to the question. Your answer is saved on the card, and it goes to the agent that asked. An agent in a terminal gets it too, with Enter.

**Copy as image** shows cards and visuals as empty frames with a name.

The tools are at the bottom. The arrow at their right end folds them, and the keys still work.

**Each thread has its canvas.** The panel opens the canvas of the thread beside it and changes with the thread. A thread starts with the canvas of its project. Pick another one in the menu, and that thread keeps it. An agent can make a canvas for its own thread, such as one for each pull request. Switching threads saves words you are still typing to the canvas you typed them on.

**A story has steps.** When an agent numbers its cards and visuals, two buttons over the tools take you from one to the next.

While a card waits for you, the activity strip of kagan says so, also when the panel is closed. It speaks about the canvas of the thread on screen; click it to open the canvas.

If a canvas cannot open, the panel says why and offers **Try again**. A slow open says it is opening instead of showing a blank sheet.

The menu at the top left switches the canvas, adds a canvas, resets a canvas or deletes a canvas. It closes when focus leaves it.

**A sticky note talks to the agent.** Write one, and it goes to the thread beside the canvas, with the item it sits on and the command that prints the canvas. Change its text, and it goes again. The drawing does not go with it, so a large drawing costs no tokens. In a thread with no agent, such as a shell, the note waits without Enter, because Enter would run it as a command. If the agent cannot take it, the note stays on the canvas and the agent reads it there. If you change threads while you write, the note is saved but not sent.

## For agents

The plugin adds three tools:

| Tool | Job |
| --- | --- |
| `canvas_read` | Lists the canvases, prints one canvas as one line per element, or gives one element whole |
| `canvas_look` | Moves your view to the elements it names, or to the whole canvas |
| `canvas_edit` | Applies a list of changes, all or nothing, and returns the new ids and the lines that changed. With `create`, it makes a missing canvas |

Four commands: list the canvases, draw one as text, move your view, and print the folder for pictures.

```sh
kg canvas list
kg canvas show [name] [id...]
kg canvas look <name> [id...]
kg canvas images
```

`kg canvas show` is how an agent sees the canvas without a screenshot. Without a name, it draws the canvas of its own thread. With ids, it draws only that part, larger, with the words inside.

```
┌────────────────────────┐                 ┌────────────────────────┐
│b1 web                  │                 │b2 db                   │
│                        ├────────────────►┤                        │
└────────────────────────┘                 └────────────────────────┘

b1 box 0,0 200x80 "web"
b2 box 340,0 200x80 "db"
a3 arrow 200,40 -> 340,40 b1->b2
```

| On the canvas | What it is |
| --- | --- |
| Card | A plan, a decision (also with pictures side by side), a check for you to try, a draft for you to fix and approve, or a finding, from small JSON |
| Visual | Any HTML and CSS, with Markdown, Mermaid, Vega charts, code, TeX and picture files |
| Note, box, arrow, text, free line | The same elements that you draw |

An agent's HTML runs no script and loads nothing from the web. [Security](SECURITY.md) says how.

The `canvas` skill teaches an agent all of this. Undo covers agent edits too. Each canvas keeps 25 steps.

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
