import { test } from "node:test";
import assert from "node:assert/strict";

import * as host from "../test/kagan-stub.mjs";
import "./main.ts";

/** Waits until the plugin's loops are waiting for work. */
async function start() {
  host.clear();
  await new Promise((resolve) => setTimeout(resolve, 5));
}

const page = (id: number, call: string, fields: Record<string, unknown> = {}) => ({
  id: String(id),
  kind: "page",
  message: { id, call, ...fields },
});

test("a CLI job and an agent tool answer through the real dispatch", async () => {
  await start();
  host.enqueue({ id: "1", kind: "cli", command: "list", argv: [], cwd: "/", projectId: "proj_1" });
  await host.until(() => host.snapshot().replies.length === 1);
  assert.deepEqual(host.snapshot().replies[0], { id: "1", value: { exitCode: 0, stdout: "No canvases yet." } });

  host.enqueue(page(1, "open", { name: "board" }));
  await host.until(() => host.snapshot().posted.some((item) => item.message?.reply === 1));
  const open = host.snapshot().posted.find((item) => item.message?.reply === 1)?.message;
  assert.equal(open?.ok, true);
  assert.equal(open?.value.name, "board");

  host.enqueue({
    id: "2",
    kind: "tool",
    name: "canvas_edit",
    input: { name: "board", ops: [{ op: "add", element: { type: "box", x: 0, y: 0, w: 100, h: 80, label: "web" } }] },
    threadId: "thr_1",
  });
  await host.until(() => host.snapshot().replies.some((item) => item.id === "2"));
  const edited = host.snapshot().replies.find((item) => item.id === "2")?.value;
  assert.match(edited.text, /added: b1/);

  host.enqueue({ id: "3", kind: "tool", name: "canvas_read", input: {}, threadId: "thr_1" });
  await host.until(() => host.snapshot().replies.some((item) => item.id === "3"));
  assert.equal(host.snapshot().replies.find((item) => item.id === "3")?.value.text, "board");

  host.enqueue({ id: "4", kind: "cli", command: "show", argv: ["Board"], cwd: "/", projectId: "proj_1" });
  await host.until(() => host.snapshot().replies.some((item) => item.id === "4"));
  assert.match(host.snapshot().replies.find((item) => item.id === "4")?.value.stdout, /b1 box 0,0 100x80 "web"/);
});

test("a page reply, a command, a note, and a picture reach the host", async () => {
  await start();
  host.enqueue(page(10, "open", { name: "board" }));
  await host.until(() => host.snapshot().posted.length > 0);

  host.enqueue(page(14, "apply", { name: "board", ops: [{ op: "add", element: { type: "note", text: "tidy up" } }] }));
  host.enqueue(page(11, "note", { name: "board", element: "n1" }));
  await host.until(() => host.snapshot().posted.some((item) => item.message?.reply === 11));
  assert.equal(host.snapshot().typed.length, 0);
  assert.equal(host.snapshot().pastes[0].threadId, "thr_1");
  assert.match(host.snapshot().pastes[0].text, /Note n1: "tidy up"/);

  host.enqueue({ id: "12", kind: "command", command: "open" });
  await host.until(() => host.snapshot().panels.includes("canvas"));

  host.enqueue(page(13, "pngChunk", { upload: "u", index: 0, last: true, data: "QUJD" }));
  await host.until(() => host.snapshot().clipboard.length === 1);
  assert.deepEqual(host.snapshot().clipboard, ["QUJD"]);
});

test("a look opens the panel, waits for a closed one, and never moves another thread's view", async () => {
  await start();
  const look = (id: string, threadId: string) => host.enqueue({ id, kind: "tool", name: "canvas_look", input: { name: "board" }, threadId });
  const heard = async (id: string) => {
    await host.until(() => host.snapshot().replies.some((item) => item.id === id));
    return host.snapshot().replies.find((item) => item.id === id)?.value.text;
  };
  const waiting = async (id: number) => {
    host.enqueue(page(id, "context"));
    await host.until(() => host.snapshot().posted.some((item) => item.message?.reply === id));
    return host.snapshot().posted.find((item) => item.message?.reply === id)?.message.value.look;
  };
  host.enqueue(page(50, "open", { name: "board" }));
  host.enqueue({ id: "51", kind: "tool", name: "canvas_edit", input: { name: "board", ops: [{ op: "add", element: { type: "box", x: 0, y: 0, w: 100, h: 80, label: "a" } }] }, threadId: "thr_1" });
  await heard("51");

  look("52", "thr_1");
  assert.match(await heard("52"), /shows the whole canvas/);
  const box = { x: 0, y: 0, w: 100, h: 80 };
  assert.deepEqual(host.snapshot().posted.find((item) => item.message?.push === "look")?.message, { push: "look", name: "board", box });
  assert.deepEqual(host.snapshot().panels, ["canvas"]);
  assert.equal(await waiting(53), null);

  host.setPanelClosed(true);
  look("54", "thr_1");
  await heard("54");
  host.setPanelClosed(false);
  assert.deepEqual(await waiting(55), { name: "board", box });
  assert.equal(await waiting(56), null);

  look("57", "thr_2");
  assert.match(await heard("57"), /did not move/);
  host.enqueue({ id: "58", kind: "cli", command: "look", argv: ["board"], cwd: "/", threadId: "thr_2" });
  await host.until(() => host.snapshot().replies.some((item) => item.id === "58"));
  assert.match(host.snapshot().replies.find((item) => item.id === "58")?.value.stdout, /did not move/);
  assert.equal(host.snapshot().panels.length, 2);
});

test("the activity strip counts the open cards on the canvas of the thread on screen, with the panel closed", async () => {
  await start();
  host.setPanelClosed(true);
  const ask = (id: string, name: string, threadId: string) =>
    host.enqueue({ id, kind: "tool", name: "canvas_edit", input: { name, create: true, ops: [{ add: "draft", for: "Dana", text: "Done" }] }, threadId });
  ask("60", "pr-7", "thr_1");
  await host.until(() => host.snapshot().status?.text === "1 card needs you");
  assert.deepEqual(host.snapshot().status, { text: "1 card needs you", tone: "needs", tooltip: 'On the canvas "pr-7"' });
  ask("61", "pr-7", "thr_1");
  await host.until(() => host.snapshot().status?.text === "2 cards need you");
  ask("62", "pr-8", "thr_2");
  await host.until(() => host.snapshot().replies.some((item) => item.id === "62"));
  assert.equal(host.snapshot().status?.text, "2 cards need you");

  host.goTo("thr_2");
  await host.until(() => host.snapshot().status?.tooltip === 'On the canvas "pr-8"');
  host.enqueue(page(63, "answer", { name: "pr-8", element: "c1", text: "Done" }));
  await host.until(() => host.snapshot().status === null);
  host.goTo("thr_1");
  await host.until(() => host.snapshot().status?.text === "2 cards need you");
});

test("a press goes to the terminal of the agent that drew it, and pastes when it has none", async () => {
  await start();
  host.enqueue(page(30, "open", { name: "board" }));
  host.enqueue({ id: "31", kind: "tool", name: "canvas_edit", input: { name: "board", ops: [{ op: "add", element: { type: "visual", html: "<b>x</b>" } }] }, threadId: "thr_2" });
  await host.until(() => host.snapshot().replies.some((item) => item.id === "31"));
  const press = (id: number) => page(id, "press", { name: "board", element: "v1", action: "go", fields: {} });
  const heard = async (id: number) => {
    await host.until(() => host.snapshot().posted.some((item) => item.message?.reply === id));
    return host.snapshot().posted.find((item) => item.message?.reply === id)?.message.value.heard;
  };
  host.enqueue(press(32));
  assert.equal(await heard(32), "sent");
  assert.equal(host.snapshot().typed[0].threadId, "thr_2");
  host.enqueue(press(33));
  assert.equal(await heard(33), "sent");
  assert.equal(host.snapshot().typed[1].threadId, "thr_2");
  // thr_1 runs a shell: Enter would run the note as a command.
  host.enqueue(page(34, "apply", { name: "board", ops: [{ op: "add", element: { type: "note", text: "$(rm x)" } }] }));
  host.enqueue(page(35, "note", { name: "board", element: "n2" }));
  assert.equal(await heard(35), "pasted");
  assert.equal(host.snapshot().typed.length, 2);
  assert.equal(host.snapshot().pastes[0].threadId, "thr_1");
});

test("a malformed page message is answered, and a failed job is reported", async () => {
  await start();
  host.enqueue({ id: "20", kind: "page", message: { id: 5, call: "bogus" } });
  await host.until(() => host.snapshot().posted.some((item) => item.message?.reply === 5));
  const refused = host.snapshot().posted.find((item) => item.message?.reply === 5)?.message;
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not understand/);

  host.enqueue({ id: "21", kind: "tool", name: "canvas_read", input: { name: "nope" }, threadId: "thr_1" });
  await host.until(() => host.snapshot().replies.some((item) => item.id === "21"));
  assert.equal(host.snapshot().replies.find((item) => item.id === "21")?.value.isError, true);
  assert.match(host.snapshot().replies.find((item) => item.id === "21")?.value.text, /No canvas named "nope"/);
});

test("a focus or theme change does not resend the context, and a thread change opens its panel status", async () => {
  await start();
  host.clear();
  host.wakeContext({ focused: false });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(host.snapshot().posted.filter((item) => item.message?.push === "context").length, 0);
  host.wakeContext({ threadId: "thr_2" });
  await host.until(() => host.snapshot().posted.some((item) => item.message?.push === "context" && item.message.threadId === "thr_2"));
});

test("the status command opens the panel", async () => {
  await start();
  host.enqueue({ id: "70", kind: "command", command: "show" });
  await host.until(() => host.snapshot().panels.includes("canvas"));
});

test("an agent tool after a quiet spell does not rest for the idle time", async () => {
  await start();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const began = Date.now();
  host.enqueue({
    id: "71",
    kind: "tool",
    name: "canvas_edit",
    input: { name: "board", create: true, ops: [{ op: "add", element: { type: "box", x: 0, y: 0, w: 100, h: 80, label: "web" } }] },
    threadId: "thr_1",
  });
  await host.until(() => host.snapshot().replies.some((item) => item.id === "71"));
  const elapsed = Date.now() - began;
  assert.ok(elapsed < 100, `an edit after 200 ms idle took ${elapsed} ms`);
});

test("unexpected loop rejections are logged", async () => {
  await start();
  host.failContext("context broke");
  await host.until(() => host.snapshot().logs.some((entry) => entry.message === "context loop stopped: context broke"));
  host.failNext("job broke");
  await host.until(() => host.snapshot().logs.some((entry) => entry.message === "job loop stopped: job broke"));
  assert.deepEqual(
    host.snapshot().logs.map((entry) => entry.level),
    ["error", "error"],
  );
});
