# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the plugin uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added
- Opt-in project rule `reconcile` (`kg kanban rules --reconcile on|off`, default `off`) and coarse ticket
  write-scope tags (`ticket.footprints_json`, `ticket add/edit --footprint <scope>`).
- Level-triggered deterministic reconciler (`reconciler.js`) active only in `auto` mode with
  `reconcile: true`: WIP- and footprint-bounded Backlog admission with writer dispatch, gate-passing
  In progress to Review with independent reviewer dispatch, bounded Review fix rounds seeded with the
  reviewer verdict, and gate-passing Review to Done with immediate unblocked admission. Every side
  effect is fenced by `mode_epoch` and recorded in `effect_ledger`.
- Scoped O(1) ticket briefing `kg kanban brief --ticket <ref> --json` returning the target ticket,
  immediate neighborhood, recent verdicts/comments, gate diagnostics, footprint collisions and active
  thread telemetry.
- Exception-only supervisor wakes under deterministic reconciliation, formatted to point at
  `kg kanban brief --ticket #<n> --json`.

### Changed
- Kanban CI runs `tsc --noEmit` over the plugin, page code and tests against the strict
  discriminated `kagan/jobs` `Job` union, so impossible host wire event checks fail typecheck.

## 0.4.1 — 2026-12-24

### Added
- A **Kanban board** button in the thread's page header opens the board. kagan draws a limited number
  of plugin buttons there and lists the rest in the **…** menu.

## 0.4.0 — 2026-12-24

### Added
- **New ticket** is a primary button at the end of the board toolbar, and **C** opens the quick-add
  composer above the cards. **Show more** stays on Done.
- The open-ticket command keeps its Command-I shortcut and its row in the thread actions menu. The
  manifest adds no power or surface that `main` does not have beyond that menu row.
- Ticket **Reviews** loads changed files and pull requests only when that tab opens, with its own
  loading and error states. A large relationship menu has a filter field.
- The board toolbar uses one quiet button style, one primary **New ticket** button and the search
  field; its secondary actions fold into **More** at 280 px so it fits in two rows. Cards at rest
  show their title, one meta line (including sub-ticket progress when there are sub-tickets) and a
  thread status line only while work runs; **Start thread**, threads, parent, blocker and issue links
  live in the card menu. Proposed cards use a secondary Accept button, and colour marks only what
  needs you and the one primary button. The board and list fold into stacked columns and wrapping
  headers on narrow panels, including 280 px; on wide screens **More** holds only other projects.
- The ticket page shows a loading state while its detail arrives; delete dialogs focus Cancel and
  keep Tab inside the dialog. Empty columns, loading repos and list errors each have a clear state.

### Changed
- The board only loads its selected and shown projects, and ticket detail loads one ticket instead
  of the whole project. Linked live threads are read in one list call per project with archived
  threads left out of the list; a ticket's detail reads only the archived threads it shows. Board
  payloads omit full descriptions and carry the ready facts a move or Done hand-off needs, and
  trim fields the page does not draw.
- Writes refresh once, and a closed page stops refreshing until it asks for state again. Events
  that only change a thread's busy mark no longer refresh when that mark did not change. Loading
  the plugin no longer reads events for every active thread until the ticket list opens.
- Card rows and sidebar rows are reused across updates, so a state push rebuilds only the row that
  changed. The board keeps its columns mounted, and drag targets and relationship choices are
  indexed once instead of rebuilt per item.
- New append-only indexes cover `ticket_thread(ticket_id)`, `handoff_source(thread_id)` and
  `ticket(project_id, stage)`. Moves, deletes and handoff reads use parallel host calls.
- Runs as a web plugin for kagan 0.27.0: the board and ticket detail are an HTML page in the center,
  and the ticket list is an HTML page that fills the replaceable sidebar slot. Both are served from
  `ui/`, use the Workbench theme classes and `kagan.request`/`kagan` pushes, and update on store
  events without polling while idle.
- Menus use `.kagan-menu`, selects use native `.kagan-select`, thread state uses `.kagan-status`,
  and Markdown is rendered in the page. Drag and drop, keyboard menu navigation, keyboard card moves
  through the ticket menu, confirm dialogs and thread links stay available.
- The entry uses kagan's ES module job loop (`kagan/jobs`), needs `"kagan": ">=0.27.0"`, and has no
  native UI imports. Page `openUrl` actions now use the explicit `openUrl` power.

### Fixed
- The board command's default key is `secondary-shift-u`, so it no longer clashes with
  PreviousThreadNeedingYou on macOS.
- Sidebar rows keep a distinct mark for each bundled agent, expose listitem and button semantics
  with named Focus/Board/fold controls, status marks name the thread state in words, and thread
  rows carry `data-thread-id`.
- Disabled Save, Submit thread and comment controls say why on screen, and placeholders use the
  muted colour.
- Opening the ticket already on screen from its menu returns to Overview and clears the open form.
- Board moves again work from a compact push for ready stories and bugs, agent move acceptance and
  leaving Done. Search keeps its keyboard after each letter, quick add clears on Enter and creates
  fast typed titles in order (a failed title comes back beside later typing), the loose thread menu
  opens, and a form over an empty search keeps the columns. A loose count follows updates, and a
  refresh requested during an action runs once after it ends without clearing an action error; the
  error stays until dismissed or the next action starts. Leaving Done restores threads in
  lifecycle-owner order and each worktree once, naming any thread it could not restore.
- A linked thread moved to another project is read by id, shows on its ticket and makes a move to
  Done ask first; a failed lookup is unknown, not gone.
- Description facts are cached per ticket and parsed once per refresh, only when needed, with large
  boards yielding between slices. A cancelled drag never leaves a card dimmed, and a card's cached
  copy follows its start problem, Done threads and unknown threads.
- Menu actions keep focus on the card or the menu button, and Escape or Rules/Repos from More returns
  focus to that button.
- Dialog focus returns to the card, and leaving a ticket returns it to the card; opening a ticket
  gives focus to **All tickets**.
- A refresh no longer takes the keyboard out of an open menu, its filter or the Rules form, and
  Start thread, Import issue, Rules and Edit ticket leave the focus on the page. A
  thread that finishes starting does not take the keyboard from what you type, and when a focused
  control goes away **C** and **N** still work. A failed start keeps its prompt, and a start that ends
  does not close a form you opened meanwhile.
- Quick add waits for a running action, such as a repo link, and then adds each title to the
  project it was typed in, without hiding that action's error. A failed
  thread list shows its error and keeps the board. An empty heading line in a description no longer
  hides the heading after it. A board too large for one message no longer stops later updates.
- The list error state has Retry, the empty board says where to add a project, and dialogs and
  controls use only theme colors and sizes.
- README and SECURITY list the `openUrl` power (opens links in your browser).

## 0.2.0 — unreleased

### Changed
- Moving a ticket to Done writes the stage first and archives its threads after it. A failure now
  leaves a Done ticket with its threads, and a second move to Done archives the rest.
- The personas folder is read only. The plugin no longer runs `git pull` in it on open. It runs
  `git rev-parse` only, to choose a worktree when it starts a thread.
- The setting for an agent's move to Done says that it archives every live thread, and that it also
  lets an agent delete a ticket or archive another thread.

### Added
- **Show the pull request of a ticket's branch**, on by default, turns off the `gh pr list` read.
- CI on Linux, macOS and Windows runs the tests and `kg plugin check`.

### Fixed
- The schema history is append only again. A board that recorded two statements an earlier release
  edited in place has those two rows repaired once, instead of a retry on every open.
- A Done ticket with live threads offers **Move to Done again** in its menu, so the note after a
  failed archive has a control on the board.
- Leaving Done no longer unarchives a thread that is already live.

## 0.1.1

Board parity with the reference board: drag and drop, cards, sidebar rows and the ticket page.

## 0.1.0

First release: a ticket board over kagan threads, with tickets, stages, threads, handoff, personas,
GitHub issue import and a CLI.
