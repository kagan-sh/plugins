# Changelog

## 2.1.2

### Fixed

- The drawing goes on behind the tools at the bottom instead of being cut off above them. You can draw and move the canvas there too.

## 2.1.1

### Changed

- The name is Canvas again, without V2: in the plugin list, the header button and the panel tab.

## 2.1.0

### Added

- Click the **Canvas** line in kagan's activity strip to open the panel beside the current thread.
- Loading and error states: a slow open says it is opening, and a failed open says why with **Try again**.
- The canvas menu takes focus, moves with arrow keys and Home/End, and Escape returns focus to its button. It closes when focus leaves it. Closing the delete dialog returns focus to the canvas. While focus is in the menu, its keys and copy, cut or paste do not reach the drawing behind it.

### Changed

- Replaced zod with a small boundary validator. `main.js` is about 125 KB instead of 860 KB, and plugin load takes about 5 ms and 250 KB instead of about 30 ms and 3.4 MB. The page no longer ships zod or loads KaTeX's stylesheet until a visual shows maths.
- Opening the panel asks for the thread's canvas once rather than loading a fallback first, agent changes no longer refetch the canvas list, and the script only sends a context change when the thread or project changes.
- Page/agent ops are checked once at the boundary; the result document is still checked at the canvas edge. Measuring heights no longer reorders the canvas list.
- UI chrome follows kagan's `--font-ui` and `--focus` tokens while drawing text keeps Nunito; errors announce as alerts.
- A look that arrives while the panel is loading stays on its canvas, also when the context call fails. Leaving for Settings keeps the current canvas and any half-typed words; switching threads saves half-typed words to the canvas they were typed on first. An unfinished drag, draw, resize or erase ends without an effect when the canvas changes, also when it began while the next canvas was still loading.
- The style panel moves to the bottom left when it would cover what you selected, and stays there while you press **Duplicate** again.
- Large drawings lay out in shorter stretches, concurrent layouts share one rest budget, and idle time does not add to a rest. A saved edit stays reported as saved if layout fails, takes too long for its layout check, or cannot be kept with its thread.
- A failed maths stylesheet is retried the next time a maths visual draws.
- The always-available **Open Canvas panel** command lets the activity strip open the canvas. Because the manifest gains that command, kagan asks you to approve the update again.

### Removed

- The `zod` runtime dependency.

## 2.0.0

### Added

- Cards: a plan, a decision, a check, a draft and a finding. You answer a decision on the canvas, and the agent that asked gets the answer.
- A decision can show a picture, the good and the bad of each option, side by side.
- A check lists things to try. You mark each one as works or broken.
- A draft holds a message or a pull request text. You fix it on the canvas, copy it, and approve it. The agent gets the final words, and still asks before it posts them.
- Code in `diff` colors whole lines that were added or removed.
- Visuals: any HTML and CSS from an agent, with Markdown, Mermaid, Vega charts, code, TeX and picture files.
- Sticky notes, for you and for agents. A note or a free line on a card or a visual moves with it, and an agent reads which one it is on.
- A new item finds a free place, or goes beside another one with `near`. A taller item pushes the items under it down.
- An agent can move your view with `canvas_look` or `kg canvas look`: it glides to the elements it names, or shows the whole canvas. Your own scroll or click stops it. A thread that is not on screen cannot move it, with the tool or the command.
- Each thread has its canvas, and the panel changes with the thread. A canvas you pick stays with the thread you picked it for.
- An agent can make a canvas for its thread: `canvas_edit` with `"create": true`.
- `kg canvas show` draws the canvas as text, so an agent sees it without a screenshot. With ids it draws that part closer, with the words inside. Without a name it draws the canvas of its own thread.
- Cards and visuals can have a `step`. Two buttons over the tools, and `]` and `[`, take you through them.
- The activity strip says how many cards need you, also while the panel is closed.
- The height of a visual that no panel has drawn yet is marked as a guess.
- `canvas_read` takes an `id` and gives one element whole. `kg canvas images` prints the folder for pictures.

### Changed

- Agents write shorter ops, such as `{"add":"plan","steps":[...]}`. The full form from version 1 still works.
- The skill is about a third of its old length. The rules for boxes and arrows are in their own file, which an agent reads only when it draws them.
- An edit answers with the id and place of what it added, and no longer repeats its content.
- The name is Canvas V2. The plugin id is the same, so drawings from version 1 open as they were.
- The plugin asks for one more power, **chat**, to send an answer to the agent. kagan asks you to approve it, and the line in the activity strip.
- In `canvas_edit`, names like `n1`, `c1` and `v1` are ids now, so `as` does not take them.
- A sticky note goes to the thread beside the canvas as you write it. It replaces the Send box and its thread list.
- Undo and redo are beside the canvas name. Zoom is at the top right. The tools are at the bottom center, and they fold.
- Each undo step has its own row in the database, so an edit on a large canvas with many steps stays fast. Steps from version 1 move over.
- A canvas holds 1 MB.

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
