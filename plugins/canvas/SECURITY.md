# Security

Canvas asks for three powers:

- **database**: it keeps each canvas, its undo steps and its redo steps in the plugin's own database file.
- **threads**: it reads thread titles for the thread picker, and it reads the project of a thread to name a new canvas.
- **clipboard write**: it puts a PNG of the drawing on the clipboard. On Linux, kagan refuses this call, and the menu row is off.

It runs no program. It reads no folder. It uses no network. It sends no data off the computer.

The panel is a web page under the kagan CSP. It loads only the plugin's own files, and it talks only to this plugin. The plugin checks every field of every message before a call runs.

The plugin id is `dev.kagan.canvas`. Removing the plugin clears its record, its page stores and its secrets. It does not delete the plugin's data folder, so your drawings stay on disk. They are in `database.sqlite3` under `plugins/dev.kagan.canvas/data` in kagan's data folder (`~/.kagan` by default). Delete that folder to remove them.

Report a problem at <https://github.com/kagan-sh/canvas/issues>. Do not include secrets in an issue.

Use the latest release. Older versions get no fix.
