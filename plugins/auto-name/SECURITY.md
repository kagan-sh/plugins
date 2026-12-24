# Security

Auto Name asks for two powers:

- **threads**: it reads a thread, its events, its environment and its project, and it renames the thread one time. In model mode it starts a hidden ACP chat with the provider you chose, waits for its reply, stops it and archives it.
- **database**: it keeps one SQLite file in its own data folder.

Deterministic mode, the default, runs no program, reads no folder, fetches nothing from the network and sends no data off the computer.

Model mode sends a bounded, redacted excerpt of each candidate thread's prompt, up to three recent lines and up to eight shortened file paths to the provider and model you select. It replaces bearer tokens, common API key shapes, `KEY=`, `TOKEN=` and similar assignments, URLs, email addresses, home folder names and IP addresses before sending. Auto Name does not run a process itself; kagan starts the provider in its own chat thread.

Report a problem at <https://github.com/kagan-sh/auto-name/issues>. Do not include secrets in an issue.

Use the latest release. Older versions get no fix.
