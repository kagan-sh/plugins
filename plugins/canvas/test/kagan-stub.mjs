import { memoryDatabase } from "./sqlite.mjs";

// A stand-in for the kagan host modules main.ts imports. The test loader maps `kagan/*` here,
// so the production job dispatch, store, and SQL adapter run in node:test.
const state = {
  queue: [],
  waiter: null,
  contextWaiter: null,
  replies: [],
  failures: [],
  posted: [],
  panels: [],
  pastes: [],
  typed: [],
  chats: [],
  chatBusy: false,
  panelClosed: false,
  clipboard: [],
  logs: [],
  status: null,
  context: { threadId: "thr_1", projectId: "proj_1", focused: true, theme: "light" },
  threads: [
    { id: "thr_1", projectId: "proj_1", title: "This thread", status: "idle", agent: null },
    { id: "thr_2", projectId: "proj_1", title: "Claude", status: "idle", agent: "claude" },
  ],
  projects: [{ id: "proj_1", name: "My App" }],
};

export function next() {
  if (state.queue.length > 0) return Promise.resolve(state.queue.shift());
  return new Promise((resolve, reject) => {
    state.waiter = { resolve, reject };
  });
}

export function reply(id, value) {
  state.replies.push({ id, value });
}

export function fail(id, message) {
  state.failures.push({ id, message });
}

export async function post(panelId, message) {
  if (state.panelClosed) throw new Error("the panel is closed");
  state.posted.push({ panelId, message });
}

export function context() {
  return state.context;
}

export function onContextChanged() {
  return new Promise((resolve, reject) => {
    state.contextWaiter = { resolve, reject };
  });
}

export async function openPanel(panelId) {
  state.panels.push(panelId);
}

export function threadOnScreen(threadId) {
  return state.context.threadId === threadId;
}

export async function pasteIntoThread(threadId, text) {
  state.pastes.push({ threadId, text });
}

/** kagan/chat: a chat takes the prompt unless the test says it is busy. */
export async function send(threadId, text) {
  if (state.chatBusy) throw new Error("a reply is still open");
  state.chats.push({ threadId, text });
}

/** kagan/threads: types the text and presses Enter. */
export async function sendThread(threadId, text) {
  state.typed.push({ threadId, text });
}

export function setChatBusy(busy) {
  state.chatBusy = busy;
}

export function setPanelClosed(closed) {
  state.panelClosed = closed;
}

export function writeClipboardPng(base64) {
  state.clipboard.push(base64);
}

export function setStatus(text, options) {
  state.status = text === null ? null : { text, ...options };
}

/** Test control: the person goes to another thread. */
export function goTo(threadId) {
  state.context = { ...state.context, threadId };
  state.contextWaiter?.resolve(state.context);
}

/** Test control: the window's focus or theme changed, without changing the thread. */
export function wakeContext(change = {}) {
  state.context = { ...state.context, ...change };
  state.contextWaiter?.resolve(state.context);
}

export function log(level, message) {
  state.logs.push({ level, message });
}

export async function get(id) {
  const thread = state.threads.find((candidate) => candidate.id === id);
  if (thread === undefined) throw new Error(`no thread ${id}`);
  return thread;
}

export async function project(id) {
  const found = state.projects.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`no project ${id}`);
  return found;
}

export async function projects() {
  return state.projects;
}

const database = memoryDatabase();
export const { migrate, query, transaction } = database;

/** Test control: put one job in the plugin's queue. */
export function enqueue(job) {
  if (state.waiter !== null) {
    const wake = state.waiter;
    state.waiter = null;
    wake.resolve(job);
    return;
  }
  state.queue.push(job);
}

/** Test control: make the pending job wait reject, as on unload or an unexpected loop failure. */
export function failNext(message = "the plugin was unloaded") {
  const waiter = state.waiter;
  state.waiter = null;
  waiter?.reject(new Error(message));
}

/** Test control: make the pending context wait reject. */
export function failContext(message = "the plugin was unloaded") {
  const waiter = state.contextWaiter;
  state.contextWaiter = null;
  waiter?.reject(new Error(message));
}

export function snapshot() {
  return {
    replies: [...state.replies],
    failures: [...state.failures],
    posted: [...state.posted],
    panels: [...state.panels],
    pastes: [...state.pastes],
    typed: [...state.typed],
    chats: [...state.chats],
    clipboard: [...state.clipboard],
    logs: [...state.logs],
    status: state.status,
  };
}

export function clear() {
  state.queue.length = 0;
  state.replies.length = 0;
  state.failures.length = 0;
  state.posted.length = 0;
  state.panels.length = 0;
  state.pastes.length = 0;
  state.typed.length = 0;
  state.chats.length = 0;
  state.chatBusy = false;
  state.panelClosed = false;
  state.clipboard.length = 0;
  state.logs.length = 0;
  if (database.migrated()) database.db.exec("DELETE FROM diagrams; DELETE FROM steps; DELETE FROM thread_canvases");
}

/** Waits for a condition the plugin reaches after a few microtasks. */
export async function until(check, timeoutMs = 1000) {
  const start = Date.now();
  for (;;) {
    if (check()) return;
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for the plugin");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
