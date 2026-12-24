# How the canvas plugin is built

One kagan plugin: a web panel for the drawing, and the plugin's entry file behind it.
There is no server and no second app.

## Parts

| Part | Files | Job |
| --- | --- | --- |
| Entry | `src/main.ts` | Takes a job, sends the answer, tells the panel that the canvas changed |
| Host side | `src/host/` | Saved canvases, undo, agent tools, CLI, page calls, PNG pieces |
| Validation | `src/schema.ts`, `src/model.ts`, `src/protocol.ts` | Small hand-written boundary checks with the same safeParse shape; no parser library in the script or page |
| Agent format | `src/notation.ts`, `skills/canvas/` | The short ops an agent writes, turned into full ones. A test runs every example in the skill |
| Model | `src/model.ts`, `src/diagram.ts`, `src/route.ts` | Elements, ops, the text agents read, arrow routes |
| Cards | `src/cards.ts` | The shape of a plan, a decision, a check, a draft and a finding, and the answer |
| Text picture | `src/picture.ts` | The canvas in box-drawing characters, for `kg canvas show` |
| Places | `src/place.ts`, `src/attach.ts` | A free spot for a new item, the push when one grows, the marks that ride on an item |
| Panel | `src/ui/` | The page: tools, renderers, undo, zoom |
| Items | `src/ui/items/` | Cards and visuals as HTML under the ink; `render/` cleans an agent's HTML and draws its blocks |

The page is plain HTML, CSS and JavaScript in `ui/`. The host writes its theme tokens
into `/__kagan/theme.css`, and the page uses them, so the drawing follows light and dark.
UI chrome follows `--font-ui` and `--focus`; drawing text keeps Nunito so measurements and exported
images match. KaTeX's stylesheet loads with the first `x-math` block.

## The page and the plugin

The page cannot reach kagan: a page gets no powers. It posts one JSON message to the
plugin, and the plugin posts the answer back. `src/protocol.ts` holds both directions and
checks every field before a call runs. The validator is written in `src/schema.ts` so neither side
ships a parser library; errors keep the field path and a plain sentence.

The page asks for the thread's canvas after `context` answers, so opening the panel sends one
`open` with the thread id. Agent `changed` pushes reload only the open canvas, not the canvas list.
While the panel waits for the first answer it shows a loading state; a failed open keeps the reason
and a **Try again** control on screen. The activity strip's **Canvas** item runs the `show` command,
which opens the panel.

Operations come to the plugin as jobs: a tool call, a `kg canvas` command, the header
button, or a page message. The job loop in `src/main.ts` takes a job, and the panel and
the store see the result.

## Cards and visuals

A card is data, and the panel draws it. A visual is an agent's HTML in a shadow root, so its
CSS stays inside. `render/sanitize.ts` removes scripts, handlers, frames, forms and
pictures from the web, and the page CSP stops them a second time. The CSP also blocks
`style` attributes, so `render/mount.ts` sets them again through the CSSOM.

The renderer is a lazy chunk: a canvas without visuals loads none of it. Mermaid, Vega,
Shiki and KaTeX are chunks of their own.

The panel measures each item and sends the height. The plugin saves it without an undo
step and pushes the items under it down. Until then a visual's height is a guess, and agents
read it with a `?`. The same height gives no change, so two open
panels do not answer each other for ever.

Pictures are files in `images/` in the plugin's data folder. The page asks for one in
parts of 384 KiB, because a page message holds 1 MiB.

A canvas holds 1 MB, because the page gets it in one message. Each undo step is
one row, so an edit writes one step and reads none. kagan stops a plugin that computes for
50 ms at a time, so a read does not check every saved element again.

## What it asks for

| Power | Why |
| --- | --- |
| `areas: chat, database, threads` | Sends a note, an answer or a press to an agent's chat; saves each canvas in the plugin's own database file; reads a thread's project to name its canvas, and types into its terminal |
| `clipboard.write` | Put a PNG of the drawing on the clipboard (`writeClipboardPng`) |
| no network, no run, no read, no clipboard read | Nothing in the plugin needs them |

## Limits

- A web panel on Linux needs an X11 window. In a Wayland-only session, kagan says
  "The browser needs an X11 window. On Wayland, start kagan where DISPLAY is set (XWayland)."
- The clipboard takes a PNG on macOS and Windows only. kagan returns an error on Linux,
  so the menu row is disabled there and says why.
- `test/ui/canvas-page.mjs` drives the built page in headless Chromium, against
  `test/ui/stub.ts`. On kagan 0.27.0 or later, `kg ui` also drives the real panel.
- The page opens with the canvas its thread keeps, or the canvas of the thread's project. The
  table `thread_canvases` holds the canvas a person picked, or an agent made, for a thread. A
  person's pick wins, and `canvas_look` at another canvas changes nothing there.
- Finding the arrow routes of a big drawing takes longer than the 50 ms kagan gives a plugin at a time,
  so the plugin script takes `layoutSteps` with rests between (`src/host/pace.ts`) before it reads a layout.
- `kg canvas show` draws the words of a visual in reading order. It does not lay out CSS, so it
  cannot show that a visual looks wrong.
- Another plugin cannot switch the canvas: plugins reach each other only through `exports` and `powers.calls`, and
  this plugin exports no call. Each canvas is still available to agents by name.
- A note, an answer or a press goes to an agent in a terminal with Enter. If the agent shows a
  question on its screen at that moment, Enter can answer it: kagan does not tell a plugin about
  such a question. A thread whose program is not a known agent gets the text without Enter.
