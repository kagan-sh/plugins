// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { ago, foldThreadChat, foldThreadMessages, supervisorLiveState, threadTree } from "./ui-model.js";

test("a handoff time reads as a short age", () => {
  const now = Date.UTC(2026, 10, 5, 12);
  assert.equal(ago(now, now), "just now");
  assert.equal(ago(now - 20 * 60_000, now), "20 min ago");
  assert.equal(ago(now - 3 * 60 * 60_000, now), "3 h ago");
  assert.equal(ago(now - 26 * 60 * 60_000, now), "yesterday");
  assert.equal(ago(now - 4 * 24 * 60 * 60_000, now), "4 days ago");
});

test("threads list parent before child, and an orphan stays a root", () => {
  const root = { id: "thr_a", parentThreadId: null };
  const child = { id: "thr_b", parentThreadId: "thr_a" };
  const grandchild = { id: "thr_c", parentThreadId: "thr_b" };
  const orphan = { id: "thr_d", parentThreadId: "missing" };
  assert.deepEqual(threadTree([child, grandchild, root, orphan]), [[root, 0], [child, 1], [grandchild, 2], [orphan, 0]]);
  assert.deepEqual(threadTree([]), []);
});

test("thread messages fold streamed chunks, roles and order", () => {
  const messages = foldThreadMessages([
    { seq: 3, at: 30, type: "message", data: { role: "user", text: "Hello", messageId: "u1" } },
    { seq: 1, at: 10, type: "message", data: { role: "agent", text: "Hi ", messageId: "a1" } },
    { seq: 2, at: 20, type: "message", data: { role: "agent", text: "there", messageId: "a1" } },
    { seq: 4, at: 40, type: "tool", data: { id: "t1", title: "read" } },
    { seq: 5, at: 50, type: "message", data: { role: "assistant", text: "Done", messageId: "a2" } },
  ]);
  assert.deepEqual(messages.map((m) => [m.role, m.text]), [["assistant", "Hi there"], ["user", "Hello"], ["assistant", "Done"]]);
  assert.equal(foldThreadMessages(messages.map((m, i) => ({ seq: i + 1, at: m.at, type: "message", data: { role: m.role === "user" ? "user" : "agent", text: m.text, messageId: m.id } })), 2).length, 2);
});

test("thread chat folds messages, thinking chunks and tool activity in order", () => {
  const items = foldThreadChat([
    { seq: 1, at: 10, type: "message", data: { role: "user", text: "Check", messageId: "u1" } },
    { seq: 2, at: 20, type: "thread.thought", data: { text: "Look ", messageId: "th1" } },
    { seq: 3, at: 21, type: "thought", data: { text: "closer", messageId: "th1" } },
    { seq: 4, at: 30, type: "tool", data: { id: "tool_1", title: "read board", status: "running" } },
    { seq: 5, at: 31, type: "tool", data: { id: "tool_1", title: "read board", status: "completed" } },
    { seq: 6, at: 40, type: "message", data: { role: "agent", text: "Done", messageId: "a1" } },
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["message", "thought", "tool", "message"]);
  assert.equal(items[1].text, "Look closer");
  assert.equal(items[2].title, "read board");
  assert.equal(items[2].status, "completed");
  assert.equal(items[2].at, 31);
  const limited = foldThreadChat([
    { seq: 1, type: "message", data: { role: "user", text: "One", messageId: "u1" } },
    { seq: 2, type: "message", data: { role: "user", text: "Two", messageId: "u2" } },
    { seq: 3, type: "message", data: { role: "user", text: "Three", messageId: "u3" } },
  ], 2);
  assert.deepEqual(limited.map((item) => item.text), ["Two", "Three"]);
  assert.equal(foldThreadMessages([
    { seq: 1, type: "thought", data: { text: "hidden", messageId: "th1" } },
    { seq: 2, type: "tool", data: { id: "tool_1", title: "read" } },
    { seq: 3, type: "message", data: { role: "agent", text: "Visible", messageId: "m1" } },
  ]).length, 1);
});

test("supervisor live state is idle, active, busy or stopped", () => {
  assert.equal(supervisorLiveState(null), "stopped");
  assert.equal(supervisorLiveState({ status: "idle" }), "idle");
  assert.equal(supervisorLiveState({ status: "active" }), "active");
  assert.equal(supervisorLiveState({ status: "active" }, true), "busy");
  assert.equal(supervisorLiveState({ status: "error" }), "stopped");
  assert.equal(supervisorLiveState({ status: "idle", archivedAt: 10 }), "stopped");
});
