<h3 align="center">
  <img src="docs/assets/logo.svg" width="80" alt="Auto Name" /><br />
  Auto Name
</h3>

<p align="center">Thread titles for kagan, from the prompt and the files a thread changed.</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Guide</a> · <a href="https://kagan.sh">kagan.sh</a>
</p>

<p align="center">
  <img src="docs/assets/demo.gif" alt="Auto Name in kagan" width="900" />
</p>

---

Auto Name is a [kagan](https://kagan.sh) plugin. It replaces the program name in the sidebar with a short title. It reads the prompt, the changed files, the branch and the project. Deterministic mode, the default, uses no model and no network; model mode asks the provider and model you choose. The demo is a fixture scene, not a screen capture.

## Install

```sh
kg plugin install git:https://github.com/kagan-sh/auto-name@main
```

Approve **threads** and **database** when kagan asks. Needs kagan 0.27.0 or later.

## Usage

| Control | Action |
| --- | --- |
| Rename threads automatically | Names each thread one time. On by default. |
| How to generate thread names | `deterministic` (local scorer, zero model calls) or `model` (batched via chosen ACP provider/model). |
| Seconds between checks in deterministic mode | Check interval in `deterministic` mode: 15 to 120 seconds. |
| Hours between model naming runs in model mode | Schedule interval in `model` mode: 1 to 24 hours. |
| Provider program for model mode | ACP program to run (e.g. `opencode`, `claude`, `codex`, `agy`, `kimi`). |
| Model for model mode (default = provider default) | Model id passed to the provider (e.g. `opencode-go/deepseek-v4.1-flash`), or `default` for the provider's own. |
| Max words in a thread name | Sets the limit: 2, 3 or 4 words. |
| Name this thread now | Names the shown thread from its menu. Tells you when the thread keeps its title or has too little evidence. |
| Name unnamed threads now | Names every unnamed placeholder thread now using the current mode. |
| Run now | Settings action: runs one naming pass now and shows the result in a toast. |

In model mode a failed pass backs off from five minutes up to the schedule interval. The first scheduled failure shows a toast; later scheduled failures are only logged until a pass succeeds. A run you start always reports its outcome. Each model batch uses a hidden chat with the chosen provider; the worker is stopped and stays archived afterwards.

Automatic naming needs one of these: a prompt of five words (with informative terms), a work slash command, or a meaningful changed file. A shorter prompt keeps the current title. **Name this thread now** skips this bar. It also works while automatic renaming is off, and on an archived or hidden thread by command.

Kagan keeps a title after the first name. The plugin names a thread one time. A title that you set stays.

## For agents

Auto Name adds no tools and no skills. An agent does not need to call it. The plugin names a thread while the agent works, and it does not change that work.

## Platforms

| Platform | Result |
| --- | --- |
| macOS | Works |
| Windows | Works |
| Linux | Works |

Deterministic mode runs no program and makes no system call. Model mode starts your chosen provider in a hidden kagan chat. CI runs its tests on all three platforms.

## Docs

- [How a title is chosen](docs/design.md)
- [Changelog](CHANGELOG.md)
- [Security](SECURITY.md)

## License

MIT
