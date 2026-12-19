<h3 align="center">
  <img src="docs/assets/logo.svg" width="80" alt="Timeline" /><br />
  Timeline
</h3>

<p align="center">A plan as a timeline beside its kagan thread, each step traced to the decision behind it.</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Guide</a> · <a href="https://kagan.sh">kagan.sh</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/demo-dark.png" />
    <img src="docs/assets/demo-light.png" alt="Timeline in kagan" width="440" />
  </picture>
</p>

---

Timeline is a [kagan](https://kagan.sh) plugin. A planning thread keeps its plan in a small `timeline.json` file, and the Timeline tab draws it: what is done, what is being worked now, what can start next, what is blocked and on what. Each step opens to the decisions that made it, its sources and its note. The demo is the [example plan](docs/example/timeline.json), not a real project.

## Install

```sh
kg plugin install git:https://github.com/kagan-sh/timeline@main
```

This version needs kagan 0.27.0 or later.

Approve these when kagan asks:

| Ask | Why |
| --- | --- |
| Open URLs | A step's web sources, such as pull requests, open in the browser. |
| **Plans folder** setting | The one folder the plugin reads timeline files from. Pick it in Settings → Plugins → Timeline. |

## Usage

| Control | Action |
| --- | --- |
| **Timeline** button on a thread | Opens the tab for that thread. The tab follows the thread on screen. |
| Progress bar | One segment per step: done, now, ready, next, blocked. |
| Dot on a step | Large filled: now. Strong ring: ready. Grey ring: next. Red ring: blocked, with what it waits on. |
| `›` on a step | Opens its trace: who and when, the decisions with why, sources, note. |
| `N done` row | Shows the finished and dropped steps. They stay folded otherwise. |
| `N decisions` row | Shows every decision, newest first. A replaced one is struck through. |

The tab updates when the file is saved, so an agent's edit shows up without a reload.

One file is one plan. Several threads can show the same file: a planning thread, its children, a later session.

## For agents

Timeline adds one skill, `timeline`, and one command, `kg timeline`. The skill holds the file format and when to update it.

| Command | Action |
| --- | --- |
| `kg timeline use <path>` | Shows that file in this thread. The file must be valid and inside the Plans folder. |
| `kg timeline check [path]` | Checks a file, or this thread's file. Names every problem by its JSON path. |
| `kg timeline show [--json]` | Prints where the plan stands: now, ready, waiting, blocked, with each step's decisions. |

The agent writes and edits the file with its own tools. The plugin never writes it.

```json
{
  "version": 1,
  "title": "Ship the search page",
  "destination": "Search is live in staging and signed off.",
  "steps": [
    { "id": "api", "name": "Merge the search API", "status": "done", "decisions": ["D1"] },
    { "id": "ui", "name": "Build the search box", "status": "now", "after": ["api"] },
    { "id": "sign-off", "name": "Design lead signs off", "status": "blocked", "waitsOn": "Design lead back (Wed)" }
  ],
  "decisions": [
    { "id": "D1", "title": "Ship the API before the UI", "by": "Sam", "date": "11 Dec" }
  ]
}
```

A step's `status` is `done`, `now`, `next`, `blocked` or `dropped`. A `next` step whose `after` steps are all finished shows as ready. The [skill](skills/timeline/SKILL.md) lists every field.

## Platforms

| Platform | Result |
| --- | --- |
| macOS | Works |
| Windows | Tests pass in CI; the panel is not tried yet |
| Linux | Tests pass in CI; the panel is not tried yet |

The plugin runs no program and makes no network call. It reads files only inside the Plans folder.

## Docs

- [File format and agent rules](skills/timeline/SKILL.md)
- [Example plan](docs/example/timeline.json)
- [Changelog](CHANGELOG.md)
- [Security](SECURITY.md)

## License

MIT
