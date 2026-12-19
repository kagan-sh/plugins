# How the canvas plugin is built

One kagan plugin: a web panel for the drawing, and the plugin's entry file behind it.
There is no server and no second app.

## Parts

| Part | Files | Job |
| --- | --- | --- |
| Entry | `src/main.ts` | Takes a job, sends the answer, tells the panel that the canvas changed |
| Host side | `src/host/` | Saved canvases, undo, agent tools, CLI, page calls, PNG pieces |
| Model | `src/model.ts`, `src/diagram.ts`, `src/route.ts` | Elements, ops, the text agents read, arrow routes |
| Panel | `src/ui/` | The page: tools, renderers, send bar, zoom |

The page is plain HTML, CSS and JavaScript in `ui/`. The host writes its theme tokens
into `/__kagan/theme.css`, and the page uses them, so the drawing follows light and dark.

## The page and the plugin

The page cannot reach kagan: a page gets no powers. It posts one JSON message to the
plugin, and the plugin posts the answer back. `src/protocol.ts` holds both directions and
checks every field before a call runs.

Operations come to the plugin as jobs: a tool call, a `kg canvas` command, the header
button, or a page message. The job loop in `src/main.ts` takes a job, and the panel and
the store see the result.

## What it asks for

| Power | Why |
| --- | --- |
| `areas: database, threads` | Saves each canvas in the plugin's own database file; reads thread titles to paste a note |
| `clipboard.write` | Put a PNG of the drawing on the clipboard (`writeClipboardPng`) |
| no network, no run, no read, no clipboard read | Nothing in the plugin needs them |

## Limits

- A web panel on Linux needs an X11 window. In a Wayland-only session, kagan says
  "The browser needs an X11 window. On Wayland, start kagan where DISPLAY is set (XWayland)."
- The clipboard takes a PNG on macOS and Windows only. kagan returns an error on Linux,
  so the menu row is disabled there and says why.
- `test/ui/canvas-page.mjs` drives the built page in headless Chromium, against
  `test/ui/stub.ts`. On kagan 0.27.0 or later, `kg ui` also drives the real panel.
- The page opens with the canvas of its thread's project. Another plugin cannot switch
  that canvas: plugins reach each other only through `exports` and `powers.calls`, and
  this plugin exports no call. Each canvas is still available to agents by name.
- Send pastes the note without pressing Enter. `threads.send` presses Enter, and that can
  answer a prompt on screen, so the person keeps that last step.
