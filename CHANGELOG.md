# Changelog

## 0.2.0 (2026-12-17)

- Runs as a web plugin for kagan 0.27.0: the Timeline tab is an HTML page in the right sidebar, themed from the Workbench, keyboard reachable, and driven by `kg ui`.
- The entry uses kagan's ES module job loop (`kagan/jobs`) with no native UI imports.

## 0.1.0 (2026-12-14)

- The Timeline tab: a progress bar, one dot per step, finished steps folded, and a trace per step with its decisions, sources and note.
- `timeline.json`: one small file per plan, written and edited by the plan's agent.
- `kg timeline use`, `check` and `show`.
- The `timeline` skill: the file format and when to update it.
- Reads files only inside the **Plans folder** setting.
