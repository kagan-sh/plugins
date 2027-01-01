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
| Handoff | Ask a thread for a handoff. Start the next thread from the handoff. A handoff carries a machine-written **Authoritative State** checked against SQLite and git; the prior reply is fenced as untrusted prose. |
| Supervisor | Project modes `manual`, `supervised` and `auto`; `kg kanban brief --json` returns one snapshot with quiet ticks and decision-first escalations, and `kg kanban brief --ticket <ref> --json` returns a scoped ticket neighborhood. |
| Reconciler | Opt-in `kg kanban rules --reconcile on` lets `auto` mode advance ready tickets deterministically with bounded fix rounds and WIP/footprint admission; exceptions wake the supervisor with `kg kanban brief --ticket <ref> --json`. |
| Gates | Configurable transition gates: ticket shape, clean worktree and unproven completion, max fix rounds, review verdict, and optional `pr-linked` / `ci-green` checks. Gates are per project through `kg kanban rules`. |
| Reviewer threads | Threads tagged `reviewer` (or started with the review persona or `--role reviewer`) may read, comment and post verdicts, but cannot move Done, move In progress to Backlog, edit or delete tickets, archive threads, or change rules or mode. |
| History | Each ticket keeps its comments, blockers, sub-tickets and stage history. |
| Stacks | Tickets link to pull requests and stack parents; stable patch-id verdicts survive restacks, and `kg kanban stack status` reports the verified ceiling. |
| Role profiles | `kg kanban rules --role-profiles '<json>'` sets per-role thread launch `{ program, link, options }` for `implementer`, `writer`, `reviewer`, `backlog` and `supervisor`. `writer` and `implementer` fall back to each other; `""` or `null` clears the profiles. |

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
kg kanban brief --json
kg kanban mode supervised --supervisor <thread-id> --reason "triage"
kg kanban ticket add "Title" --desc "Text" --kind story --footprint "ui/"
kg kanban ticket show '#1'
kg kanban brief --ticket '#1' --json
kg kanban ticket comment '#1' "A decision"
kg kanban ticket followup '#1' "Follow-up work"
kg kanban ticket verdict '#1' approve --note "Checked the diff"
kg kanban move review '#1'
kg kanban move done '#1' --wont-do
kg kanban rules --gates '{"in-progress->review":["clean-worktree","unproven-completion"]}'
kg kanban rules --reconcile on
kg kanban rules --role-profiles '{"implementer":{"program":"agent-cli","link":"acp","options":{"mode":"fast"}}}'
kg kanban stack link '#1' --pr 12 --parent-ticket '#2' --base main
kg kanban stack verdict '#1' pass --notes "Checked the diff"
kg kanban stack status --json
kg kanban stack watch --timeout-minutes 30 --json
kg kanban repos link owner/name
kg kanban repos import owner/name 123
```

Modes are `manual` (default; no autonomous actions), `supervised` (rollover and maintenance actions allowed) and `auto` (also dispatch). Every mode change increments `mode_epoch`, and a queued autonomous action refuses to run if the epoch changed after it was queued. The deterministic reconciler is off by default; `kg kanban rules --reconcile on` enables it only in `auto` mode, where it admits WIP- and footprint-disjoint work, routes quiet writers to independent review, runs bounded fix rounds and closes gate-passing review work. Optional `--footprint <scope>` tags (repeatable or comma-separated) declare coarse write scopes on tickets.

Stage rules: Done is locked, so new work is a `ticket followup` in Backlog with `parent_id` pointing back; stages cannot be skipped except an immediate `move done --wont-do`; `Review -> Backlog` is refused; `In progress -> Backlog` is for a person or the project supervisor thread only; only one active writer may work a ticket worktree (reviewers are exempt).

Handoff statuses are persisted as `idle`, `requested`, `collecting`, `spawning`, `verifying`, `awaiting-archive`, `done` and `failed`. Effects such as settle steps, successor spawn and child reparenting are keyed in the SQLite `effect_ledger` so a crash can retry safely. A per-ticket handoff rollover cap (default 3) and a shared token budget (`budget_tokens`) stop runaway loops; a blocked reason marks the ticket **Needs you**.

Default gates are `backlog->in-progress`: `ticket-shape`; `in-progress->review`: `clean-worktree`, `unproven-completion`; `review->in-progress`: `max-fix-rounds`; `review->done`: `review-verdict`, `unproven-completion`, `acceptance-criteria-complete`. Optional `pr-linked` (In progress to Review: verifies a linked or branch-matched pull request) and `ci-green` (Review to Done: verifies the linked pull request has no failed or pending checks) gates are off unless configured. A transition may also include a `command` gate (run without a shell through the plugin's allowed programs) or a `receipt` gate:

```json
{"in-progress->review":["clean-worktree","pr-linked"],"review->done":["review-verdict","ci-green",{"type":"receipt","path":".git/checks.json","baseBranch":"origin/main"}]}
```

Moving a ticket from In progress to Review automatically links a pull request whose head branch matches the ticket's local worktree branch (or `kanban/<number>`) and persists `pr_number`, so the link survives thread archival.

The receipt JSON must contain `base_sha`, `head_sha` and `status: "PASSED"`, matching the worktree HEAD and the merge-base. Receipt and command paths never leave the repository. Context rollover thresholds default to warn `0.35`, turn end `0.50`, hard `0.70`, with a `24000` token reserve for `after-prefix` scope; override them per project with `kg kanban rules` or per role (`supervisor`, `backlog`, `implementer`, `reviewer`). Per-project role profiles set `{ program, link, options }` for thread starts and rollover successors; `kg kanban rules --json` and `kg kanban brief --json` include them as `roleProfiles`. When a profile omits `program`, the default program setting is used.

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
| Context warn / turn-end / hard ratios | Rollover thresholds as a fraction of the context window (defaults `0.35`, `0.50`, `0.70`). |
| Context reserve tokens / scope | Reserve used by `after-prefix` scope (default `24000`); scope is `total` or `after-prefix`. |
| Per-role rollover overrides | JSON object keyed by `supervisor`, `backlog`, `implementer` or `reviewer`, overriding threshold keys for that role. |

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
