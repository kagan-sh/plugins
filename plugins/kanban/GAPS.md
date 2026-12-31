# Host gaps

The board is one plain-JavaScript plugin over kagan's plugin API. These are the limits of that API
today, and what the plugin does instead.

## Workarounds

- **Archive undo** — `host.toast` takes an action, but no command unarchives a thread, so the row
  menu only archives. Unarchive from kagan's Archived list.
- **Project creation and order** — the API has no project create, reorder or ticket-count call. The
  project picker lists `threads.projects()` and switches the board.
- **Push holds** — `git config` can express one and the `gh` power would not be needed, but no
  action can release a hold, so a mistake would block a push with nowhere to undo it.
- **`--desc-file`** — a plugin has no read root for arbitrary paths. The shell sends newlines in one
  argument, so `--desc "..."` holds multi-line text.
- **Review comments** — `threads.changes` and `threads.diff` read a diff, and `host.addComment`
  works only while the plugin draws a review. There is no surface to open a diff.
- **Live work panel** — `threads.output` is raw scrollback and `threads.events` is bounded, so the
  ticket shows a thread tree and its stage history, not a transcript.
- **Agent tools** — the plugin registers none. Agents use the CLI commands and the skill.
- **Panel lifecycle** — the host sends `panel.closed` with the panel id, so the board and list stop
  refreshing as soon as its page closes; a refused page push still acts as a fallback signal.
