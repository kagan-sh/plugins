<h3 align="center">
  <img src="docs/assets/logo.svg" width="80" alt="Kanban" /><br />
  Kanban
</h3>

<p align="center">A ticket board for kagan.</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Guide</a> · <a href="https://kagan.sh">kagan.sh</a>
</p>

<p align="center">
  <img src="docs/assets/demo.gif" alt="Kanban in kagan" width="900" />
</p>

---

Kanban adds a ticket board to [kagan](https://kagan.sh). Threads attach to a ticket, which moves
through four stages: Backlog, In progress, Review and Done. A ticket created with **New ticket**
holds no threads. The board keeps all tickets in one SQLite file. A ticket is separate from the
status of its threads.

## Install

Needs kagan 0.27.0 or later.

```sh
kg plugin install git:https://github.com/kagan-sh/kanban@main
```

Approve the powers on the install screen. Open **Board** on the rail. On macOS, press
Command-Shift-U. On Windows and Linux, press Control-Shift-U. Click **New ticket**. Type a title.
Press Enter.

The plugin asks for the `gh` and `git` powers, the `threads`, `database` and `process` areas, and
the `openUrl` power (opens links in your browser).
[SECURITY.md](SECURITY.md) says what they reach.

## Usage

| The board | |
| --- | --- |
| Stages | Backlog, In progress, Review and Done. |
| Cards | The whole card opens the ticket. Drag a card to move it. |
| Ranking | Drop a card on the top or bottom edge of a Backlog card. The order is the priority. |
| Sub-tickets | Drop a card on the middle of another card. |
| Threads | Drag a thread onto a card to attach it. A thread on no ticket is loose. |
| New ticket | Use **New ticket** in the toolbar or press **C**, type a title, then press Enter. |
| Start gates | A story needs acceptance criteria. A bug needs steps to reproduce, Expected and Actual. |
| Handoff | Ask a thread for a handoff. Start the next thread from the handoff. |
| GitHub | Link a repository. Import open issues once. Read the pull request of a branch. |
| History | Each ticket keeps its comments, blockers, sub-tickets and stage history. |

| Task | How |
| --- | --- |
| Move a ticket | Drag the card onto a column, or run `kg kanban move <stage> [ticket]`. |
| Open the board | Click the board button in the thread's page header, or press Command-Shift-U (Ctrl-Shift-U on Windows and Linux). |
| Open the ticket of the thread on screen | Press Command-I on macOS, or Control-I on Windows and Linux, or choose **Kanban: open this thread's ticket** in the thread actions menu. |
| Add a ticket quickly | Press **C** on the board, or click **New ticket** in the toolbar. |
| Hand off to a new thread | Open the ticket, select **Hand off**, then choose a persona. |
| Assign a persona | Set **Default persona** for a stage. Start a thread in that stage. |
| Work with a personas repository | Set **Personas folder**. The plugin reads this folder and never writes to it. |

```sh
kg kanban list --json
kg kanban ticket add "Title" --desc "Text" --kind story
kg kanban ticket show '#1'
kg kanban ticket comment '#1' "A decision"
kg kanban move review '#1'
kg kanban move done '#1' --wont-do
kg kanban repos link owner/name
kg kanban repos import owner/name 123
```

- `#N` is a ticket number in the project. A ticket id and a thread id also work.
- Add `--json` for one JSON document.
- Run `kg kanban --help` for every command.
- Opening **Reviews** on a ticket reads changed files and `gh pr list`; the board does not run `gh` for a ticket you do not open.

Settings:

| Setting | Effect |
| --- | --- |
| Program for new threads | The program a thread starts with. |
| Personas folder | One markdown file for each persona. The plugin ships no personas. |
| Default persona | The persona for a thread started in Backlog, In progress or Review. |
| Auto-link GitHub remote | Link the remote of the project. |
| Show the pull request of a ticket's branch | Turn this off to stop the `gh pr list` read when Reviews opens. |
| Agents add tickets | Turn this off to make an agent ticket a proposal. |
| Agents move tickets | Turn this off to make an agent move a proposal. |
| Agents can move to Done | Allow an agent to move to Done, delete a ticket or archive a thread. Done archives every live thread. |

## For agents

An agent reads the ticket before it starts, and again before a move:

```sh
kg kanban ticket show
```

The plugin ships the `kanban` skill and the `kg kanban` commands. Agent instructions are in the
manifest. An agent does not create a ticket without the person. It cannot move a ticket to Done while
**Agents can move to Done** is off.

## Platforms

| System | Status |
| --- | --- |
| macOS | Works. CI runs the tests and `kg plugin check`. |
| Windows | Works. CI runs the tests and `kg plugin check`. |
| Linux | Works. CI runs the tests and `kg plugin check`. |

Kagan draws the board. The demo image above renders the board layout with sample tickets. The GitHub
features need `gh` on the PATH and a login. Without `gh`, link, import and the pull request read stop
with a message.

## Docs

- [Host gaps](GAPS.md): what the plugin API does not do yet.
- [Changelog](CHANGELOG.md)
- [Security and powers](SECURITY.md)
- [Agent skill](skills/kanban/SKILL.md)
- [kagan](https://kagan.sh)

## License

MIT. See [LICENSE](LICENSE).
