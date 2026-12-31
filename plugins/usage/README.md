<h3 align="center">
  <img src="docs/assets/logo.svg" width="80" alt="Usage" /><br />
  Usage
</h3>

<p align="center">Live provider quota and rate-limit tracking for kagan.</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Guide</a> · <a href="https://kagan.sh">kagan.sh</a>
</p>

---

Usage is a [kagan](https://kagan.sh) plugin. It tracks the quota and rate-limit windows of **Claude**, **Codex**, **Antigravity** and **OpenCode** in the footer **Usage** panel and shows a compact summary in the activity strip. It reads each provider's local sign-in and refreshes on a five-minute schedule while kagan is open.

## Install

```sh
kg plugin install git:https://github.com/kagan-sh/plugins@main --plugin plugins/usage
```

Approve these powers:

| Power | Why |
| --- | --- |
| Runs `claude` (with `USER`) | Queries Claude Code usage through its local CLI. `USER` lets Claude Code find its macOS Keychain entry. |
| Runs `agy` | Queries Antigravity usage through `agy usage --json`. |
| Runs `sqlite3` | Reads the cached OpenCode v2 credentials from `~/.local/share/opencode/opencode.db` when `auth.json` is absent. |
| Talks to `chatgpt.com` and `opencode.ai` (`GET`) | Fetches the Codex and OpenCode subscription rate-limit windows. |
| Reads `~/.codex` and `~/.local/share/opencode` | Reads the local Codex and OpenCode sign-in files. |
| Area `process` | Runs the helper programs above. |
| Five-minute schedule | Refreshes readings while kagan is open. |

Needs kagan 0.27.0 or later. A provider with no local sign-in is skipped. [SECURITY.md](SECURITY.md) says what the powers reach.

## Usage

| Control | Action |
| --- | --- |
| **Usage** panel | Lives in the footer. Shows one card per signed-in provider with each quota window, percentage used and time left. |
| **Usage: Open** | Opens or focuses the footer panel and starts a refresh. |
| **Usage: Refresh** | Runs a forced refresh of every enabled provider now. |
| **Refresh** | The panel's own button; disabled while a check is running. |
| Provider chips | Show or hide a provider in the panel and activity strip. The choice is saved locally. |
| Activity strip | Shows the highest quota percentage across providers, or `Expired`, `Error`, `No limits` or `No accounts`. Click it to open the panel. |
| Meter colours | Normal, **hot** at 80% or more, and **critical** at 95% or more. Each window shows its reset time on hover. |
| Reset countdowns | Live time left until the window resets, such as `3d 4h`, `2h 10m` or `5m`. |

Readings are cached locally, so the panel shows the last reading at once after a reload. When a provider fails after a good reading, its card stays visible as **Stale** until it succeeds again. **Expired** means the provider rejected or passed its sign-in; sign in again with that provider's CLI and refresh. A provider that is rate-limiting usage checks backs off for up to five minutes.

Claude windows come from Claude Code (`5h`, `7d` and per-model entries). Codex windows come from the Codex usage API using the token in `~/.codex/auth.json` and cover the rolling and weekly limits. Antigravity windows come from `agy usage --json` and are grouped by model family. OpenCode windows come from the OpenCode Go usage API and cover the rolling (`5h`), weekly (`7d`) and monthly limits.

## For agents

Usage adds no tools, commands or skills. Agents do not need to call it. The plugin only reads usage and updates the panel and activity strip.

## Platforms

| System | Result |
| --- | --- |
| macOS | Works. Claude Code uses the macOS Keychain through `USER`; other providers read their local files and CLIs. |
| Windows | Works. `sqlite3` is needed only for the OpenCode v2 credential fallback when `auth.json` is absent. |
| Linux | Works. |

A provider appears only when its CLI or sign-in is present (`claude`, `agy`, `~/.codex/auth.json`, or OpenCode `auth.json` / `opencode.db`). Missing providers are skipped silently.

## Verify

```bash
npm test
kg plugin check .
```

## Docs

- [Changelog](CHANGELOG.md)
- [Security](SECURITY.md)

## License

MIT. See [LICENSE](LICENSE).
