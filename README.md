# Kagan Plugins

Official first-party plugins for [Kagan](https://github.com/kagan-sh/kagan).

## Plugins

| Plugin | Path | Description |
| --- | --- | --- |
| **Kanban** (`dev.kagan.kanban`) | [`plugins/kanban`](plugins/kanban) | A ticket board over kagan threads. |
| **Canvas** (`dev.kagan.canvas`) | [`plugins/canvas`](plugins/canvas) | A shared drawing canvas beside a thread. |
| **VSCodium** (`dev.kagan.vscodium`) | [`plugins/vscodium`](plugins/vscodium) | An editor panel beside a thread. |
| **ACP Registry** (`dev.kagan.acp-registry`) | [`plugins/acp-registry`](plugins/acp-registry) | Browse and install ACP agents from the registry. |
| **Auto Name** (`dev.kagan.auto-name`) | [`plugins/auto-name`](plugins/auto-name) | Names a thread once, from its prompt and changes. |
| **Timeline** (`dev.kagan.timeline`) | [`plugins/timeline`](plugins/timeline) | A plan as a timeline beside its kagan thread. |

## Install

Add the official index once in Kagan Settings → Plugins → Indexes (or via CLI):

```sh
kg plugin index add git:https://github.com/kagan-sh/plugins@main
kg plugin install kanban
```

Or install any plugin directly from its subfolder:

```sh
kg plugin install git:https://github.com/kagan-sh/plugins@main --plugin plugins/kanban
```

## License

MIT
