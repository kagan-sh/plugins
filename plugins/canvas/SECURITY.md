# Security

Canvas V2 asks for four powers and one line in the activity strip:

- **chat**: it sends your sticky note to the thread beside the canvas, and your answer to a decision, a check or a draft, or a button press in a visual, to the agent that made it. An agent in a terminal gets the text typed, with Enter. Enter also answers a question that the agent shows on its screen at that moment, so look at the terminal first. Any other program, such as a shell, gets the text pasted without Enter.
- **database**: it keeps each canvas, its undo steps and its redo steps in the plugin's own database file.
- **threads**: it reads the project of a thread to name a new canvas, and it types your words into a thread's terminal.
- **activity strip line**: it counts the cards that wait for you on the canvas of the thread on screen. For this, kagan starts the plugin when it starts.
- **clipboard write**: it puts a PNG of the drawing on the clipboard. On Linux, kagan refuses this call, and the menu row is off.

It runs no program. It reads one folder: `images` in its own data folder. It uses no network. It sends no data off the computer.

The panel is a web page under the kagan CSP. It loads only the plugin's own files, and it talks only to this plugin. The plugin checks every field of every message before a call runs.

An agent can put its own HTML on the canvas. The panel removes scripts, event handlers, frames, forms and web addresses before it shows it, and the CSP blocks them again. It stays in a shadow root, away from the panel's own controls. A visual can still show false words, so read a button before you press it.

Text from the canvas goes to an agent in quotes, with `[Canvas "name"]` in front. An answer on a card is not an approval of a risky action, and the skill tells agents so.

The plugin id is `dev.kagan.canvas`. Removing the plugin clears its record, its page stores and its secrets. It does not delete the plugin's data folder, so your drawings stay on disk. They are in `database.sqlite3` under `plugins/dev.kagan.canvas/data` in kagan's data folder (`~/.kagan` by default). Delete that folder to remove them.

Report a problem at <https://github.com/kagan-sh/plugins/issues>. Do not include secrets in an issue.

Use the latest release. Older versions get no fix.
