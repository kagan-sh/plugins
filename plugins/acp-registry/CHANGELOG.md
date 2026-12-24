# Changelog

## 0.3.0 (2026-12-24)

- Each row's status is computed once per render, so the summary, filter and rows agree without repeating lookups.
- The page updates rows in place from full state pushes instead of rebuilding the whole list, and an open page heals from any missed update; focus and scroll stay put.
- Row action failures show a toast naming the agent instead of a notice at the top of the page; every load error titles its real cause (registry or cache) and says what to do next, and the technical detail stays in the log.
- Each row shows authors (without email addresses) and license on the version line and, when different from the repository, a Website link. `Runs` shows the command that runs now; `Add runs` and `Update to` show what an add or update would save, and adding or updating refuses if the catalog changed since the row was drawn.
- The cached catalog is revalidated on read and capped at 8 MiB; a corrupt entry is skipped instead of breaking the list, and a cache missing trust fields or holding a corrupt entry is refetched without its old ETag. An offline refresh after a failed save keeps the newest list on screen.
- Until kagan has listed your saved programs once, the agents show without a count or Add, Update and Remove. Add and Update look at your saved programs again before saving, and refuse if the command saved under that name is not the one the page showed or belongs to a terminal program. Names match in any case, as they do in kagan, and an update from the page keeps the name you saved the agent under. `kg acp-registry list` shows their status as `unknown`.
- The page shows `Refreshing…` while checking without dropping focus, keeps an error notice in place while reloading, offers Clear search and filters when nothing matches, and supports `/` for search and Escape to clear a search or filter.
- A fresh in-memory catalog picks up program changes made elsewhere in kagan; a failed refresh while cached rows are listed is reported on CLI stderr.
- Links opened from the page must be `https://` without credentials, and link tooltips show the parsed host; a bad or credentialed repository or website link is dropped without hiding the agent. Saved archive-only agents show Installed with no Update button, and the binary notice appears only when there is a repository link. Registry command parts reject control (including C1), soft-hyphen, tag and bidi characters with length limits, while versions, descriptions and names strip them and are bounded.
- At 280 px rows wrap their actions below the text, descriptions clamp to three lines, and buttons show their full accessible name as a tooltip.

## 0.2.1 (2026-12-18)

- An empty catalog now says so and suggests refreshing, instead of showing a blank list; a filter with no matches keeps its own message.
- Row action names include the agent name, so Add, Update, Remove and Repo are clear one by one.
- A row action in flight visibly says Adding…, Updating… or Removing… while its buttons wait.
- The search placeholder uses the theme's muted colour so it reads clearly in both modes.
- A failed page update is written to the plugin log instead of being dropped.

## 0.2.0 (2026-12-17)

- Runs as a web plugin for kagan 0.27.0: the ACP Registry page is an HTML page in the center, themed from the Workbench, keyboard reachable, and driven by `kg ui`.
- The entry uses kagan's ES module job loop (`kagan/jobs`) with no native UI imports.
- Commands, CLI (`kg acp-registry list|add|remove`), caching, icon validation and program save/remove behaviour stay the same.

## 0.1.2

### Fixed
- Use `InputState(...)` and `new Input(...)` from `gpui-component` so the search bar renders cleanly instead of showing `Failed to render KgInput`.

## 0.1.1

- Fix `cannot read property 'get' of undefined` on live registry fetches when `response.headers` is a plain object.
- Redesign the ACP Registry page to match kagan's native page layout: centered 760px column, calm header with installed counts, `Installed` filter chip, hairline-separated horizontal agent rows with quiet typography, right-aligned secondary/ghost actions with per-row loading state, and status pills only for installed/built-in/updateable agents.

## 0.1.0

- Initial release for kagan `>=0.24.0`.
- Browses and live-searches the Agent Client Protocol registry (`cdn.agentclientprotocol.com`) with runner filter chips (`npx`, `uvx`, `binary`) and 24-hour stale-while-revalidate caching.
- Adds, updates, and removes ACP agents via `kagan/programs` with validated local SVG icons.
- Adds `kg acp-registry list|add|remove` CLI commands.
