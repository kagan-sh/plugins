<h3 align="center">
  <img src="docs/assets/logo.svg" width="80" alt="ACP Registry" /><br />
  ACP Registry
</h3>

<p align="center">Browse and install ACP agents from the Agent Client Protocol registry in kagan</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Guide</a> · <a href="https://kagan.sh">kagan.sh</a>
</p>

---

ACP Registry is a plugin for [kagan](https://kagan.sh). It browses the Agent Client Protocol registry and adds agents as saved ACP programs, so they appear in **New thread** with **Run as: Chat** and in the cross-provider model picker.

## Install

Run this command:

```bash
kg plugin install kagan-sh/acp-registry
```

This version needs kagan 0.27.0 or later.

Approve these powers:

| Power | Why |
| --- | --- |
| Talks to `cdn.agentclientprotocol.com` (`GET`) | Fetches the agent catalog and agent icons. |
| Lists your programs, saves new program lines, and asks to remove saved programs | Shows which agents are already installed and saves the ones you pick. |
| Opens links in your browser | Opens an agent's repository page. |

No shell execution power: the plugin never runs anything. It only saves command lines; kagan runs the one you start.

## Usage

| Step | Action |
| --- | --- |
| Browse agents | Run `ACP Registry: Browse agents` or open the **ACP Registry** page. |
| Refresh the list | Run `ACP Registry: Refresh agent list` or click **Refresh** (the list also revalidates itself after 24 hours). |
| Filter | Pick a runner chip (`npx`, `uvx`, `binary`) or type in the search field (`/` focuses it; Escape clears). |
| Check before adding | Each row shows the description, version, runner, authors, license, the command that runs now under **Runs**, what an add or update would save under **Add runs** / **Update to**, and links to the repository and website. |
| Add an agent | Click **Add**. Its icon is cached for kagan's program list. A failure appears as a toast naming the agent. |
| Update / remove | **Update** re-saves a changed command line; **Remove** asks you before deleting. |

## For agents

```bash
kg acp-registry list [--refresh]
kg acp-registry add <agent-id>
kg acp-registry remove <agent-id>
```

`list` prints tab-aligned `id`, `name`, `version`, `runner`, and `status` (`built-in`, `added`, `update-available`, `available`, or `unknown` when your saved programs cannot be listed). If a refresh fails while cached rows exist, the rows still print and the warning goes to stderr.

## How it works

- The catalog is `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`, cached at `${dataDir}/registry-cache.json` with a 24-hour stale-while-revalidate TTL and `If-None-Match` revalidation. Offline, the cached list stays visible with a note and a next step. The cache is capped at 8 MiB and every cached entry is revalidated on read, so a corrupt file cannot break the page; a cache missing the trust fields or holding a corrupt entry is refetched fully instead of trusted as fresh. Add and Update save only the command line the page showed, or ask you to refresh if the catalog changed.
- Distributions resolve in priority order: `npx` (`npx -y <package> …`) before `uvx` (`uvx <package> …`) before `binary` (already-on-PATH check, otherwise a repository link). Arguments are quoted so kagan reads each back as one token.
- Icons are fetched only when you add an agent, must come from the registry CDN over HTTPS, and must be small (≤ 64 KiB), inert SVGs — no scripts, no external fetches, no event attributes. They are cached at `${dataDir}/icons/<id>.svg` and re-validated by kagan on save. A bad icon falls back to saving without one.
- A saved agent whose runner (`npx` or `uvx`) is not installed shows a hint to install Node.js or `uv` first.

## Verify

```bash
npm test
kg plugin check .
```

## Docs

- [Changelog](CHANGELOG.md)
- [Security](SECURITY.md)

## License

MIT
