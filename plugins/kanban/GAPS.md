# Host gaps

The board is one plain-JavaScript plugin over kagan's plugin API. These are the limits of that API
today, and what the plugin does instead.

## Workarounds

- **Archive undo** — `host.toast` takes an action, but no command unarchives a thread, so the row
  menu only archives. Unarchive from kagan's Archived list.
- **Row menus in the replaced sidebar** — a `replaces: threads` panel may not use DropdownMenu,
  Select or Dialog. Rows offer Open ticket, the next stage, Start and Archive inline. The full move
  list, pin and delete stay on the board.
- **Project creation and order** — the API has no project create, reorder or ticket-count call. The
  project picker lists `threads.projects()` and switches the board.
- **Compact board** — a view cannot measure its own width, so the four columns scroll horizontally
  instead of folding into tabs.
- **Push holds** — `git config` can express one and the `gh` power would not be needed, but no
  action can release a hold, so a mistake would block a push with nowhere to undo it.
- **`--desc-file`** — a plugin has no read root for arbitrary paths. The shell sends newlines in one
  argument, so `--desc "..."` holds multi-line text.
- **Review comments** — `threads.changes` and `threads.diff` read a diff, and `host.addComment`
  works only while the plugin draws a review. There is no surface to open a diff.
- **Live work panel** — `threads.output` is raw scrollback and `threads.events` is bounded, so the
  ticket shows a thread tree and its stage history, not a transcript.
- **Agent tools** — the plugin registers none. Agents use the CLI commands and the skill.
