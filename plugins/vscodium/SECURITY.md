# Security

Do not open a public issue for a security problem. Use GitHub's private report: **Security** → **Advisories** → **Report a vulnerability**.

## Powers

The plugin asks for these powers and no others:

- Download the pinned VSCodium release from `github.com`, `objects.githubusercontent.com` and
  `release-assets.githubusercontent.com` (up to 300 MB each), checked against its SHA-256 digest.
- Run `tar` to unpack the download into the plugin's data folder.
- Run the bundled launcher from the plugin's data folder, and keep it running as a sidecar on
  ports 47321 to 47323.
- Run `realpath` and `git`.
- Talk to 127.0.0.1 on ports 47321 to 47323.
- Read the `process` and `threads` areas.

The plugin does not open your files itself. It does not read your environment itself. The bundled
editor runs with kagan's fixed environment allowlist, plus `ELECTRON_OZONE_PLATFORM_HINT=x11` on
Linux (see `docs/limits.md`). The plugin does not reach your network beyond those hosts and ports.
kagan shows these powers on the install screen before you approve them.

## The editor server

- The server listens on 127.0.0.1 only, never on your network.
- The plugin gives the server a random connection token. The plugin writes the token to the page address and hides it in the log.
- The plugin keeps the connection token in a file in its private data folder, never on the command line.
- The server accepts the VSCodium license terms at start.
- kagan stops the server when you quit the app or turn off the plugin.
