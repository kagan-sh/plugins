// @ts-check
// In-memory thread host used by the store, handoff and CLI tests.
export const state = {
  threads: new Map(),
  projects: [{ id: "prj_1", kind: "project", name: "One", path: "/tmp/one", sort: 1 }],
  environments: new Map(),
  sent: [],
  pasted: [],
  spawned: [],
  optionCalls: [],
  optionError: null,
  unarchived: [],
  restored: [],
  reparented: [],
  sendIfIdleCalls: [],
  queues: new Map(),
  queueCalls: [],
  unqueueCalls: [],
  queueError: null,
  unqueueError: null,
  interactions: new Map(),
  eventsByThread: new Map(),
  listOptions: [],
  calls: { get: 0, list: 0, events: 0, changes: 0 },
  output: "",
  readError: null,
  listError: null,
  archiveError: null,
  sendHook: null,
};

export function reset() {
  state.threads.clear();
  state.environments.clear();
  state.sent.length = 0;
  state.pasted.length = 0;
  state.spawned.length = 0;
  state.optionCalls.length = 0;
  state.optionError = null;
  state.unarchived.length = 0;
  state.restored.length = 0;
  state.reparented.length = 0;
  state.sendIfIdleCalls.length = 0;
  state.queues.clear();
  state.queueCalls.length = 0;
  state.unqueueCalls.length = 0;
  state.queueError = null;
  state.unqueueError = null;
  state.interactions.clear();
  state.eventsByThread.clear();
  state.listOptions.length = 0;
  state.calls = { get: 0, list: 0, events: 0, changes: 0 };
  state.output = "";
  state.readError = null;
  state.listError = null;
  state.archiveError = null;
  state.sendHook = null;
}

export function addThread(id, extra = {}) {
  const thread = {
    id, projectId: "prj_1", title: `Thread ${id}`, status: "idle", visibility: "visible", pinned: false,
    lastReadAt: 0, latestAttentionAt: 0, archivedAt: null, createdAt: 1, updatedAt: 1, ...extra,
  };
  state.threads.set(id, thread);
  return thread;
}

export async function get(id) {
  state.calls.get += 1;
  if (state.readError) throw state.readError;
  const thread = state.threads.get(id);
  if (!thread) throw new Error(`No thread ${id}`);
  return thread;
}
export async function list(options = {}) {
  const { projectId, archived } = options;
  state.calls.list += 1;
  if (state.listError) throw state.listError;
  state.listOptions.push(options);
  return [...state.threads.values()].filter(thread => (!projectId || thread.projectId === projectId)
    && (archived === undefined || (thread.archivedAt !== null) === archived));
}
export async function spawn(options) {
  const id = `thr_${state.spawned.length + 1}`;
  const metadata = options.metadata && typeof options.metadata === "object" ? { ...options.metadata } : undefined;
  const thread = addThread(id, { projectId: options.projectId, title: options.title ?? id, status: "idle", ...(metadata ? { metadata } : {}) });
  state.spawned.push({ id, options });
  return thread;
}
export async function stop(id) { await get(id); }
export async function setOption(id, key, value) {
  await get(id);
  if (state.optionError) throw state.optionError;
  state.optionCalls.push({ id, key, value });
  return { id, key, value };
}
export async function send(id, text) {
  await get(id);
  if (state.sendHook) await state.sendHook(id, text);
  state.sent.push({ id, text });
}
export async function sendIfIdle(id, text, options = {}) {
  const thread = await get(id);
  state.sendIfIdleCalls.push({ id, text, options });
  if (["active", "starting", "stopping", "pending"].includes(thread.status)) {
    if (!options.queueIfBusy) return { sent: false, queued: false, reason: "thread is busy" };
    return { sent: false, queued: true };
  }
  state.sent.push({ id, text });
  return { sent: true, queued: false };
}
export async function queue(id) {
  await get(id);
  if (state.queueError) throw state.queueError;
  state.queueCalls.push(id);
  return (state.queues.get(id) ?? []).map(message => ({
    ...message,
    ...(Array.isArray(message.attachments) ? { attachments: [...message.attachments] } : {}),
  }));
}
export async function unqueue(id, message) {
  await get(id);
  if (state.unqueueError) throw state.unqueueError;
  state.unqueueCalls.push({ id, message });
  const list = state.queues.get(id);
  if (!list) return;
  const index = list.findIndex(item => String(item.id) === String(message));
  if (index >= 0) list.splice(index, 1);
}
export async function pendingInteractions(id) { await get(id); return state.interactions.get(id) ?? []; }
export async function reparent(childId, newParentId) {
  const child = await get(childId);
  if (newParentId) await get(newParentId);
  child.parentThreadId = newParentId;
  state.reparented.push({ childId, parentId: newParentId });
  return child;
}
export async function output(id) { await get(id); return { output: state.output }; }
export async function archive(id) {
  if (state.archiveError) throw state.archiveError;
  (await get(id)).archivedAt = 1;
}
export async function unarchive(id) {
  const thread = await get(id);
  const ownerId = thread.lifecycleOwnerThreadId;
  if (ownerId && state.threads.get(ownerId)?.archivedAt != null) throw new Error("unarchive the lifecycle owner first");
  state.unarchived.push(id);
  thread.archivedAt = null;
}
export async function remove(id) { state.threads.delete(id); }
export async function setPinned(id, pinned) { (await get(id)).pinned = Boolean(pinned); }
export async function rename(id, title) { (await get(id)).title = title; return get(id); }
export async function metadata(id) {
  const thread = state.threads.get(id);
  return thread?.metadata ?? null;
}
export async function setMetadata(id, value) {
  const thread = await get(id);
  thread.metadata = value && typeof value === "object" ? { ...value } : value;
}
export function addEvent(threadId, event = {}) {
  const list = state.eventsByThread.get(threadId) ?? [];
  const seq = event.seq ?? (list.reduce((max, item) => Math.max(max, Number(item.seq ?? 0)), 0) + 1);
  const entry = { threadId, at: 1, type: "message", ...event, seq };
  list.push(entry);
  state.eventsByThread.set(threadId, list);
  return entry;
}
export async function events(id, options = {}) {
  state.calls.events += 1;
  const list = state.eventsByThread.get(id) ?? [];
  const desc = options.order === "desc";
  let out = [...list].sort((a, b) => (Number(a.seq ?? 0) - Number(b.seq ?? 0)) * (desc ? -1 : 1));
  if (options.afterSeq != null) out = out.filter((event) => Number(event.seq ?? 0) > Number(options.afterSeq));
  if (options.limit != null) out = out.slice(0, Math.max(0, Number(options.limit)));
  return out;
}
export async function waitEvent() { return null; }
export async function wait() { return "waiting"; }
export async function ask() { return "ask_1"; }
export function sidebar() { return { projects: state.projects, sections: [], threads: [...state.threads.values()] }; }
export async function changes() { state.calls.changes += 1; return { files: [], added: 0, removed: 0, base: "main", repository: true }; }
export async function diff() { return { path: "", revision: "", binary: false, truncated: false, tooLarge: false, hunks: [], file: null, added: 0, removed: 0 }; }
export async function projects() { return state.projects; }
export async function project(id) {
  const found = state.projects.find(project => project.id === id);
  if (!found) throw new Error(`No project ${id}`);
  return found;
}
export async function environment(id) {
  const found = state.environments.get(id);
  if (!found) throw new Error(`No environment ${id}`);
  return found;
}
export async function restoreEnvironment(threadId) {
  state.restored.push(threadId);
  const thread = await get(threadId);
  const env = state.environments.get(thread.environmentId);
  if (env) env.status = "ready";
  return { id: thread.environmentId ?? "env_1", projectId: thread.projectId, path: "/tmp/one", status: "ready", provider: "worktree" };
}
