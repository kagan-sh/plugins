# Security

Report a vulnerability in a [security advisory](https://github.com/kagan-sh/kanban/security/advisories/new).
Do not open a public issue.

## Powers

The plugin asks for these powers at install:

| Power | What it can do |
|---|---|
| `gh` | Runs the GitHub CLI as your user. It can read, push, merge, comment and change repository settings. The board only runs read commands (`gh repo view`, `gh issue`, `gh search`, `gh pr list`). |
| `git` | Runs `git rev-parse --verify HEAD` to choose a worktree when the board starts a thread. It runs no other `git` command. |
| `threads` | Reads the threads kagan lists, archives and unarchives a thread, starts a thread. |
| `database` | Reads and writes the plugin's own SQLite file under `<kagan data>/plugins/dev.kagan.kanban/`. |
| `process` | Runs the `gh` and `git` programs above. |
| `openUrl` | Opens links in your browser: links in ticket descriptions, comments and pull requests. |

The plugin reads one folder you choose, the personas folder, and never writes to it.
It reads thread output and events to make handoffs and the briefing. It reads changed files and
pull requests only when a ticket's Reviews tab opens. The plugin makes no network request of its
own. `gh` makes the GitHub calls. The board reads the live thread list of shown projects and reads
a linked thread by id when it is not in that list.

Turn off **Show the pull request of a ticket's branch** to stop the `gh pr list` read.
