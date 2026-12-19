# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the plugin uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## 0.3.0 — unreleased

### Changed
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
  with named Focus/Board/fold controls, and status marks name the thread state in words.
- Disabled Save, Submit thread and comment controls say why on screen, and placeholders use the
  muted colour.
- Opening the ticket already on screen from its menu returns to Overview and clears the open form.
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
