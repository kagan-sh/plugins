// @ts-check
// Host wire events may arrive either as unprefixed EventKind type names ("usage", "turn.ended", ...)
// or with the plugin's "thread." prefix. Both spellings normalize to the same canonical name.
export function normalizeEventType(type) {
  const raw = String(type ?? "").trim();
  if (!raw) return "";
  if (raw.startsWith("thread.") || raw.startsWith("panel.") || raw.startsWith("ticket.")) return raw;
  return `thread.${raw}`;
}
