# Kagan Plugins

Official first-party plugins for [Kagan](https://github.com/kagan-sh/kagan) — the native Rust/GPUI agentic IDE you extend by asking.

## Plugins

| Plugin | Path | Description |
| --- | --- | --- |
| **Kanban** (`dev.kagan.kanban`) | [`plugins/kanban`](plugins/kanban) | A ticket board over kagan threads. |
| **Canvas** (`dev.kagan.canvas`) | [`plugins/canvas`](plugins/canvas) | A free-form canvas beside a thread, for you and your agents. |
| **VSCodium** (`dev.kagan.vscodium`) | [`plugins/vscodium`](plugins/vscodium) | An editor panel beside a thread. |
| **ACP Registry** (`dev.kagan.acp-registry`) | [`plugins/acp-registry`](plugins/acp-registry) | Browse and install ACP agents from the registry. |
| **Auto Name** (`dev.kagan.auto-name`) | [`plugins/auto-name`](plugins/auto-name) | Names a thread once, from its prompt and changes. |
| **Usage** (`dev.kagan.usage`) | [`plugins/usage`](plugins/usage) | Live provider quota and rate-limit tracking. |

## Install

Add the official index once in **Settings → Plugins → Indexes** (or via CLI):

```sh
kg plugin index add git:https://github.com/kagan-sh/plugins@main
kg plugin install kanban
```

Or install any plugin directly from its subfolder:

```sh
kg plugin install git:https://github.com/kagan-sh/plugins@main --plugin plugins/kanban
```

Nothing from a plugin runs until you review its powers card and click **Install**.

## Build your own plugin

Inside Kagan, click **New plugin…** and describe what you want — your agent scaffolds, validates, and tests it in an isolated preview window before asking you to install:

```sh
kg plugin new my-plugin
kg plugin check ./my-plugin
kg plugin preview start ./my-plugin
kg plugin install ./my-plugin
```

Full guide: [docs.kagan.sh/build-plugin.html](https://docs.kagan.sh/build-plugin.html).

## Ecosystem & License

Part of [kagan-sh](https://github.com/kagan-sh) ([Kagan IDE](https://github.com/kagan-sh/kagan) · [Vocodr](https://github.com/kagan-sh/vocodr)). Licensed under [MIT](LICENSE).
