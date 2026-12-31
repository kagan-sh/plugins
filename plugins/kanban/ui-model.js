// @ts-check

export function ago(at, now = Date.now()) {
  const minutes = Math.round((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}
/** Threads in parent-before-child order, with their depth in the ticket's thread tree. */
export function threadTree(list) {
  const ids = new Set(list.map(thread => thread.id));
  const children = new Map();
  const roots = [];
  for (const thread of list) {
    if (thread.parentThreadId && ids.has(thread.parentThreadId)) {
      children.set(thread.parentThreadId, [...(children.get(thread.parentThreadId) ?? []), thread]);
    } else roots.push(thread);
  }
  const out = [];
  const walk = (thread, depth) => {
    out.push([thread, depth]);
    for (const child of children.get(thread.id) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return out;
}

/** @param {string} oldText @param {string} next */
function joinChunk(oldText, next) {
  if (!next || next === oldText || oldText.startsWith(next)) return oldText;
  return next.startsWith(oldText) ? next : oldText + next;
}

/**
 * Folds thread message events into a compact chat history.
 * Streamed message chunks share `data.messageId`; the newest chunk wins or extends the previous text.
 * @param {any[]} events
 * @param {number} [limit]
 */
export function foldThreadMessages(events, limit = 20) {
  const ordered = [...(events ?? [])].sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));
  /** @type {any[]} */
  const messages = [];
  const byId = new Map();
  for (const event of ordered) {
    const type = String(event?.type ?? "").replace(/^thread\./, "");
    if (type !== "message") continue;
    const data = event.data && typeof event.data === "object" ? event.data : {};
    const rawRole = String(data.role ?? "").toLowerCase();
    const role = rawRole === "user" ? "user" : rawRole === "assistant" || rawRole === "agent" ? "assistant" : null;
    const text = typeof data.text === "string" ? data.text : "";
    if (!role || !text) continue;
    const id = typeof data.messageId === "string" && data.messageId ? data.messageId : `m:${event.seq ?? messages.length}`;
    const at = Number(event.at ?? 0);
    const existing = byId.get(id);
    if (existing) {
      existing.text = joinChunk(existing.text, text);
      if (at) existing.at = at;
      continue;
    }
    const message = { id, role, text, at };
    byId.set(id, message);
    messages.push(message);
  }
  const max = Math.max(1, Number(limit) || 20);
  return messages.slice(-max);
}

/**
 * Live orchestrator state from a thread record and its busy mark.
 * @param {any} thread
 * @param {boolean} [isBusy]
 * @returns {"idle" | "active" | "busy" | "stopped"}
 */
export function supervisorLiveState(thread, isBusy = false) {
  if (!thread) return "stopped";
  if (thread.archivedAt !== null && thread.archivedAt !== undefined) return "stopped";
  if (isBusy) return "busy";
  const status = String(thread.status ?? "").toLowerCase();
  if (status === "active" || status === "starting") return "active";
  if (status === "error" || status === "failed" || status === "stopping" || status === "stopped") return "stopped";
  return "idle";
}
