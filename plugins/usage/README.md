# Usage

Live provider quota and rate-limit tracking for [Kagan](https://kagan.sh).

Tracks **Claude**, **Codex**, **Antigravity**, and **OpenCode** usage windows in a bottom-left **Plugins** shelf panel and displays a live summary in the bottom activity strip.

## Install

```bash
kg plugin install git:https://github.com/kagan-sh/plugins@main --plugin plugins/usage
```

Requires Kagan `>=0.27.0`.

## Powers

| Power | Why |
| --- | --- |
| Runs `claude` and `agy` | Queries local Claude Code and Antigravity CLI usage status. |
| Talks to `chatgpt.com` and `opencode.ai` (`GET`) | Fetches Codex and OpenCode subscription rate-limit windows. |
| Reads `~/.codex` and `~/.local/share/opencode` | Reads local Codex and OpenCode sign-in credentials. |
| Runs on a 5-minute schedule | Keeps the activity strip and cached readings fresh while Kagan is open. |

## Verify

```bash
npm test
kg plugin check .
```

## License

MIT
