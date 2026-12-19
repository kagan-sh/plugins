---
name: timeline
description: Keep a plan's timeline.json so the person sees it as a timeline beside the thread. Use in a planning or Intake thread that keeps a plan and a decision log, when a step or decision changes.
---

# Timeline

The Timeline tab draws one plan as a line of steps: what is done, what is now, what is next or blocked and on what, and which decision made each step. You keep the data in a `timeline.json` next to the plan. The plugin only reads it.

## When

- **Create** it when the plan first has steps and a destination: write the whole file in one go, run `kg timeline check <path>`, then `kg timeline use <path>` in this thread.
- **Update** it in the same turn as the plan: a step changes status, a decision is made or replaced, a wait is learned. Make a small edit to the file; the open panel picks it up when the file is saved.
- **Read** it with `kg timeline show` before choosing what to do next.

The file is the timeline of the plan, not of the thread. Another thread that works the same plan runs `kg timeline use` on the same file. The file must sit inside the Plans folder the person chose in Settings; `use` and `check` say so if it does not.

## The file

```json
{
  "version": 1,
  "title": "Ship the search page",
  "destination": "Search is live in staging and the design lead has signed it off.",
  "updated": "2026-12-14",
  "steps": [
    { "id": "merge-api", "name": "Merge the search API", "status": "done", "when": "14 Dec", "who": "Sam",
      "decisions": ["D1"], "links": [{ "label": "PR #42", "url": "https://github.com/acme/shop/pull/42" }] },
    { "id": "staging-test", "name": "Test search in staging", "status": "next", "when": "15 Dec", "after": ["merge-api"] },
    { "id": "sign-off", "name": "Design lead signs off", "status": "blocked", "waitsOn": "Design lead back (Wed)",
      "decisions": ["D3"], "links": [{ "label": "Review notes", "path": "/abs/path/review-notes.md" }] }
  ],
  "decisions": [
    { "id": "D1", "title": "Ship the API before the UI", "by": "Sam", "date": "2026-12-13" },
    { "id": "D2", "title": "Ask for sign-off by email today", "by": "Sam", "date": "2026-12-13" },
    { "id": "D3", "title": "Ask for sign-off in person on Wed", "by": "Sam", "date": "2026-12-14", "why": "Staging does not need the answer", "replaces": "D2" }
  ]
}
```

Steps, in the order they happen:

| Field | Need | Meaning |
| --- | --- | --- |
| `id` | yes | Short, stable slug. Never reuse one. |
| `name` | yes | What the step is, in words a person reads. The panel shows names, not ids. |
| `status` | yes | `done`, `now` (being worked), `next`, `blocked`, or `dropped` (kept so the trace stays). |
| `when` | no | A date or plain words: `"14 Dec"`, `"Wed 16 Dec (unconfirmed)"`, `"after UAT"`. |
| `who` | no | Who does it. |
| `after` | no | Step ids this step waits for. A `next` step whose `after` steps are all done or dropped shows as **Ready**. |
| `waitsOn` | no | A person or event outside the plan: `"Design lead back (Wed)"`. A `blocked` step needs `waitsOn` or `after`. |
| `decisions` | no | Decision ids that made this step happen. |
| `links` | no | Sources: `{ "label", "url" }` for a web page (opens in the browser), or `{ "label", "path" }` for a file. |
| `note` | no | One or two lines the person needs that fit nowhere else. |

Decisions: `id` and `title` are needed; `by`, `date`, `why`, `links` are optional. When a decision replaces an earlier one, give the new one `"replaces": "<old id>"` and keep the old one: the panel strikes it through.

## Rules

- One decision lives in the plan's decision log; the timeline holds its id, a one-line title, and why. Do not copy the whole text.
- Mark a step `done` only when it is checked, not when it is asked for.
- Keep at most one or two steps `now`.
- Prefer `dropped` to deleting a step that a decision refers to.
- After every edit, `kg timeline check` must pass. It names each problem by its JSON path.
