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

function eventType(event) {
  return String(event?.type ?? "").replace(/^thread\./, "");
}

function cleanId(value) {
  return typeof value === "string" && value ? value : "";
}

function toolTitle(data) {
  for (const key of ["title", "name", "tool", "label", "command"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "tool";
}

function foldChat(events, max) {
  const ordered = [...(events ?? [])].sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));
  /** @type {any[]} */
  const items = [];
  const byKey = new Map();
  for (const event of ordered) {
    const type = eventType(event);
    const data = event.data && typeof event.data === "object" ? event.data : {};
    const at = Number(event.at ?? 0);
    if (type === "message") {
      const rawRole = String(data.role ?? "").toLowerCase();
      const role = rawRole === "user" ? "user" : rawRole === "assistant" || rawRole === "agent" ? "assistant" : null;
      const text = typeof data.text === "string" ? data.text : "";
      if (!role || !text) continue;
      const id = cleanId(data.messageId) || `m:${event.seq ?? items.length}`;
      const key = `message:${id}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.text = joinChunk(existing.text, text);
        if (at) existing.at = at;
        continue;
      }
      const message = { kind: "message", id, role, text, at };
      byKey.set(key, message);
      items.push(message);
      continue;
    }
    if (type === "thought" || type === "thinking") {
      const text = typeof data.text === "string" ? data.text : typeof data.thought === "string" ? data.thought : "";
      if (!text) continue;
      const id = cleanId(data.messageId) || cleanId(data.id) || `t:${event.seq ?? items.length}`;
      const key = `thought:${id}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.text = joinChunk(existing.text, text);
        if (at) existing.at = at;
        continue;
      }
      const thought = { kind: "thought", id, text, at };
      byKey.set(key, thought);
      items.push(thought);
      continue;
    }
    if (type === "tool") {
      const rawId = data.id ?? data.callId ?? data.toolCallId ?? data.messageId ?? data.name ?? data.title;
      const id = cleanId(rawId) || `tool:${event.seq ?? items.length}`;
      const title = toolTitle(data);
      const rawStatus = data.status ?? data.state ?? "";
      const status = typeof rawStatus === "string" ? rawStatus : String(rawStatus ?? "");
      const key = `tool:${id}`;
      const existing = byKey.get(key);
      if (existing) {
        if (title && title !== "tool") existing.title = title;
        else if (!existing.title) existing.title = title;
        if (status) existing.status = status;
        if (at) existing.at = at;
        continue;
      }
      const tool = { kind: "tool", id, title, status, at };
      byKey.set(key, tool);
      items.push(tool);
    }
  }
  return items.slice(-max);
}

/**
 * Folds thread message events into a compact chat history.
 * Streamed message chunks share `data.messageId`; the newest chunk wins or extends the previous text.
 * @param {any[]} events
 * @param {number} [limit]
 */
export function foldThreadMessages(events, limit = 20) {
  const max = Math.max(1, Number(limit) || 20);
  return foldChat(events, Number.MAX_SAFE_INTEGER)
    .filter((item) => item.kind === "message")
    .slice(-max);
}

/**
 * Folds messages, thinking and tool activity into one chronological chat feed.
 * Consecutive thought and message chunks merge by id; tool events with the same id update in place.
 * @param {any[]} events
 * @param {number} [limit]
 */
export function foldThreadChat(events, limit = 40) {
  const max = Math.max(1, Number(limit) || 40);
  return foldChat(events, max);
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
