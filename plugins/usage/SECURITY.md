# Security

Do not open a public issue for a security problem. Use GitHub's private report: **Security** → **Advisories** → **Report a vulnerability**.

## Powers

The plugin asks for these powers and no others:

- Run `claude` with `USER` set from your home folder name, so Claude Code can find its macOS Keychain entry.
- Run `agy usage --json` to read Antigravity quotas.
- Run `sqlite3 -readonly` against `~/.local/share/opencode/opencode.db` to read OpenCode v2 credentials when `auth.json` is absent.
- Read `~/.codex` and `~/.local/share/opencode` for local sign-in files.
- `GET` requests to `chatgpt.com` (Codex usage) and `opencode.ai` (OpenCode usage).
- The `process` area to run the programs above.

kagan shows these powers on the install screen before you approve them.

## Credentials and network

- The plugin reads `~/.codex/auth.json` and OpenCode's `auth.json` or `opencode.db`. It never writes to those folders.
- The Codex bearer token is sent only to `https://chatgpt.com/backend-api/wham/usage`, with the account id from the token when present. The OpenCode bearer token is sent only to `https://opencode.ai/zen/go/v1/usage`.
- Tokens are never logged, posted to the page, or stored by the plugin. The panel receives only labels, plan names, emails decoded from the Codex token, window percentages and reset times.
- The plugin writes one small config file (`empty-mcp.json`) in its own data folder for the Claude Code query, and keeps cached readings and provider toggles in the panel's local storage.
- The plugin makes no other network request and reads no other folder.

## Page

The panel is a web page under kagan's CSP. It loads only the plugin's own files and talks only to this plugin. Usage text placed in the page is inserted as text, not HTML.

## Reporting

Report a vulnerability through the repository's [security advisories](https://github.com/kagan-sh/plugins/security/advisories/new). Do not include tokens or credentials in an issue. Use the latest release; older versions get no fix.
