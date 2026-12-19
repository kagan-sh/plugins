# Security

Timeline asks for one power and one setting:

- **Open URLs**: it opens a step's web source in the browser when you click it. It opens only `http` and `https` links from the timeline file.
- **Plans folder**: a folder setting you pick. The plugin reads timeline files only inside it, and refuses a path outside it.

It writes one file, `links.json`, in its own data folder: which thread shows which timeline file. It never writes a timeline file.

It runs no program. It fetches nothing from the network. It sends no data off the computer.

Report a problem at <https://github.com/kagan-sh/timeline/issues>. Do not include secrets in an issue.

Use the latest release. Older versions get no fix.
