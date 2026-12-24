import { test } from "node:test";
import assert from "node:assert/strict";

import { memoryDatabase } from "../../test/sqlite.mjs";
import { runCli, runPage, runTool, type Deps } from "./actions.ts";
import { applyOps, type Doc, type Op } from "../model.ts";
import type { Look, PageRequest } from "../protocol.ts";
import { IMAGE_PART_BYTES } from "./images.ts";
import { createSqlRows } from "./sql.ts";
import { createStore } from "./store.ts";
import { PngUploads } from "./upload.ts";

function setup() {
  const store = createStore(createSqlRows(memoryDatabase()));
  const announced: Doc[] = [];
  const told: { threadId: string; text: string }[] = [];
  const pngs: string[] = [];
  const looks: Look[] = [];
  const moves: { threadId: string | undefined; name: string }[] = [];
  const deps: Deps = {
    store,
    png: new PngUploads(),
    async announce(doc) {
      announced.push(doc);
    },
    async moved(threadId, name) {
      moves.push({ threadId, name });
    },
    async look(look, threadId) {
      if (threadId === "thr_away") return false;
      looks.push(look);
      return true;
    },
    waitingLook: () => null,
    async tell(threadId, text) {
      told.push({ threadId, text });
      return "sent";
    },
    async readFile(path) {
      if (path !== "images/shot.png") throw new Error(`${path} not found`);
      return new Uint8Array(IMAGE_PART_BYTES + 2).fill(7);
    },
    async imageFolder() {
      return "/data/images";
    },
    async defaultName(threadId) {
      return threadId === undefined ? "canvas" : "my-app";
    },
    writePng(base64) {
      pngs.push(base64);
    },
  };
  return { deps, announced, told, pngs, looks, moves };
}

const edit = (...ops: Op[]) => (doc: Doc) => applyOps(doc, ops);
const open = { id: 1, call: "open" as const };
const apply = (ops: unknown[]): PageRequest => ({ id: 2, call: "apply", name: "board", ops: ops as never });

test("canvas_read lists canvases, or prints one with its summary", async () => {
  const { deps } = setup();
  assert.equal(await runTool(deps, "canvas_read", {}), "No canvases yet.");
  await deps.store.open("board");
  assert.equal(await runTool(deps, "canvas_read", {}), "board");
  await deps.store.change("board", edit({ op: "add", element: { type: "box", x: 10, y: 20, w: 200, h: 80, label: "web" } }));
  const text = await runTool(deps, "canvas_read", { name: "Board" });
  assert.match(text, /canvas "board": 1 element using 10,20 to 210,100/);
  assert.match(text, /b1 box 10,20 200x80 "web"/);
});

test("an agent makes a canvas only when it says so, and it becomes its thread's own", async () => {
  const { deps, moves } = setup();
  const note = [{ add: "note", text: "hi" }];
  await assert.rejects(runTool(deps, "canvas_edit", { name: "PR 7", ops: note }, "thr_1"), /No canvas named "pr-7".*"create": true/);
  await assert.rejects(runTool(deps, "canvas_edit", { name: "pr-7", create: true, ops: [{ delete: "n9" }] }, "thr_1"), /no element n9/);
  assert.equal(await runTool(deps, "canvas_read", {}, "thr_1"), "No canvases yet.");

  assert.match(await runTool(deps, "canvas_edit", { name: "PR 7", create: true, ops: note }, "thr_1"), /added: n1/);
  assert.deepEqual(moves, [{ threadId: "thr_1", name: "pr-7" }]);
  assert.equal(await runTool(deps, "canvas_read", {}, "thr_1"), "pr-7 (beside this thread)");
  assert.equal(await runTool(deps, "canvas_read", {}, "thr_2"), "pr-7");
  const opened = async (threadId: string) => ((await runPage(deps, { ...open, threadId }, {})) as { name: string }).name;
  assert.deepEqual([await opened("thr_1"), await opened("thr_2")], ["pr-7", "my-app"]);

  // It keeps the first one, and the person's own choice wins over any of them.
  await runTool(deps, "canvas_edit", { name: "second", create: true, ops: note }, "thr_1");
  assert.equal(await opened("thr_1"), "pr-7");
  await runPage(deps, { ...open, name: "my-app", threadId: "thr_1" }, {});
  assert.equal(await opened("thr_1"), "my-app");
  await runPage(deps, { ...open, name: "second" }, { threadId: "thr_1" });
  assert.equal(await opened("thr_1"), "my-app");

  await runPage(deps, { id: 9, call: "delete", name: "my-app" }, {});
  assert.equal(await deps.store.canvasOf("thr_1"), undefined);
});

test("kg canvas show draws the thread's canvas without a name, and some elements by id", async () => {
  const { deps } = setup();
  await runTool(deps, "canvas_edit", { name: "pr-7", create: true, ops: [{ add: "box", x: 0, y: 0, label: "web" }, { add: "box", x: 900, y: 0, label: "db" }] }, "thr_1");
  const whole = (await runCli(deps, "show", [], "thr_1")).stdout ?? "";
  assert.match(whole, /│b1 web/);
  assert.match(whole, /b2 box 900,0/);
  const near = (await runCli(deps, "show", ["PR-7", "b1"])).stdout ?? "";
  assert.match(near, /│b1 web/);
  assert.doesNotMatch(near, /b2 box/);
  assert.match((await runCli(deps, "show", ["pr-7", "b9"])).stderr ?? "", /no element b9/);
});

test("canvas_edit applies ops, announces the result, and refuses a bad name or tool", async () => {
  const { deps, announced } = setup();
  await deps.store.open("board");
  const reply = await runTool(deps, "canvas_edit", {
    name: "board",
    ops: [{ op: "add", as: "web", element: { type: "box", x: 0, y: 0, w: 200, h: 80, label: "web" } }],
  });
  assert.match(reply, /added: b1/);
  assert.equal(announced.length, 1);
  await assert.rejects(runTool(deps, "canvas_edit", { name: " ", ops: [] }), /needs a name/);
  await assert.rejects(
    runTool(deps, "canvas_edit", { name: "nope", ops: [{ op: "add", element: { type: "box", x: 0, y: 0, w: 10, h: 10 } }] }),
    /No canvas named "nope"/,
  );
  await assert.rejects(runTool(deps, "draw", {}), /Unknown tool draw/);
});

test("the CLI lists, shows a normalized name, and names the usage on a wrong command", async () => {
  const { deps } = setup();
  assert.equal((await runCli(deps, "list", [])).stdout, "No canvases yet.");
  await deps.store.open("board");
  await deps.store.change("board", edit({ op: "add", element: { type: "box", x: 0, y: 0, w: 10, h: 10 } }));
  assert.equal((await runCli(deps, "list", [])).stdout, "board");
  const shown = await runCli(deps, "show", ["BOARD"]);
  assert.equal(shown.exitCode, 0);
  assert.match(shown.stdout ?? "", /canvas "board": 1 element/);
  assert.match((await runCli(deps, "show", ["nope"])).stderr ?? "", /No canvas named "nope"/);
  assert.equal((await runCli(deps, "show", [])).exitCode, 1);
  assert.equal((await runCli(deps, "delete", [])).exitCode, 1);
});

test("a saved edit is reported as saved even when laying it out fails", async () => {
  const { deps } = setup();
  await deps.store.open("board");
  const change = deps.store.change;
  let armed = true;
  const saved = { id: "b1", x: 10, y: 10, w: 20, h: 20 };
  const element = {
    ...saved,
    get type() {
      if (armed) {
        armed = false;
        throw new Error("layout failed");
      }
      return "box";
    },
  };
  deps.store = {
    ...deps.store,
    async change(name, edit, create) {
      const result = await change(name, edit, create);
      return { ...result, doc: { ...result.doc, elements: [element as never] } };
    },
  };
  const reply = await runTool(deps, "canvas_edit", { name: "board", ops: [{ op: "add", element: { type: "box", x: 10, y: 10, w: 20, h: 20 } }] });
  assert.match(reply, /Saved "board", but the layout failed: layout failed\. Added: b1/);
});

test("a saved edit past the layout time limit answers saved and says the check was skipped", async () => {
  const { deps } = setup();
  await deps.store.open("board");
  const change = deps.store.change;
  const remember = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  let jump = 0;
  Date.now = () => remember() + jump;
  // If the limit is missing, a huge rest must still settle quickly so the check fails instead of hanging.
  globalThis.setTimeout = ((handler: () => void) => realSetTimeout(handler, 0)) as typeof setTimeout;
  try {
    const wrap = (doc: Doc): Doc => ({
      ...doc,
      elements: doc.elements.map((element) => ({
        ...element,
        get type() {
          jump = 120_000;
          return element.type;
        },
      })) as Doc["elements"],
    });
    deps.store = {
      ...deps.store,
      async change(name, edit, create) {
        const result = await change(name, edit, create);
        return { ...result, before: wrap(result.before), doc: wrap(result.doc) };
      },
    };
    const reply = await runTool(deps, "canvas_edit", { name: "board", ops: [{ op: "add", element: { type: "box", x: 10, y: 10, w: 20, h: 20 } }] });
    assert.match(reply, /Saved "board"/);
    assert.match(reply, /layout check was skipped/);
    assert.equal((await deps.store.read("board")).elements.length, 1);
  } finally {
    Date.now = remember;
    globalThis.setTimeout = realSetTimeout;
  }
});

test("a saved edit is still saved when keeping it with the thread fails", async () => {
  const { deps } = setup();
  deps.store = {
    ...deps.store,
    async keep() {
      throw new Error("database busy");
    },
  };
  const reply = await runTool(deps, "canvas_edit", { name: "pr-7", create: true, ops: [{ add: "note", text: "hi" }] }, "thr_1");
  assert.match(reply, /^Saved "pr-7", but it could not be kept with this thread: database busy/);
  assert.equal((await deps.store.read("pr-7")).elements.length, 1);
});

test("a saved edit is still saved, and announced, when its thread's canvas cannot be read", async () => {
  const { deps, announced, moves } = setup();
  deps.store = {
    ...deps.store,
    async canvasOf() {
      throw new Error("database busy");
    },
  };
  const reply = await runTool(deps, "canvas_edit", { name: "pr-7", create: true, ops: [{ add: "note", text: "hi" }] }, "thr_1");
  assert.match(reply, /^Saved "pr-7", but it could not be kept with this thread: database busy\. Added: n1$/);
  assert.equal(announced.length, 1);
  assert.equal(moves.length, 0);
});

test("opening a canvas uses the panel name, else the thread's project, and creates it", async () => {
  const { deps } = setup();
  const named = (await runPage(deps, { ...open, name: "Sketch" }, {})) as { name: string; doc: Doc };
  assert.equal(named.name, "sketch");
  assert.equal(named.doc.elements.length, 0);
  assert.deepEqual(await deps.store.listNames(), ["sketch"]);

  const byThread = (await runPage(deps, { ...open, threadId: "thr_1" }, {})) as { name: string };
  assert.equal(byThread.name, "my-app");
  const byContext = (await runPage(deps, open, { threadId: "thr_2" })) as { name: string };
  assert.equal(byContext.name, "my-app");
});

test("the page reads the context and applies an edit", async () => {
  const { deps, announced } = setup();
  await runPage(deps, { ...open, name: "board" }, {});
  assert.deepEqual(await runPage(deps, { id: 3, call: "context" }, { threadId: "thr_1", projectId: "p1" }), {
    threadId: "thr_1",
    projectId: "p1",
    look: null,
  });
  const result = (await runPage(deps, apply([{ op: "add", element: { type: "box", x: 0, y: 0, w: 10, h: 10 } }]), {})) as { doc: Doc; added: string[] };
  assert.deepEqual(result.added, ["b1"]);
  assert.equal(announced.at(-1)?.rev, 1);
});

test("undo, redo, and delete go through the page", async () => {
  const { deps } = setup();
  await runPage(deps, { ...open, name: "board" }, {});
  await runPage(deps, apply([{ op: "add", element: { type: "box", x: 0, y: 0, w: 10, h: 10 } }]), {});
  assert.equal(((await runPage(deps, { id: 5, call: "undo", name: "board" }, {})) as { doc: Doc }).doc.elements.length, 0);
  assert.equal(((await runPage(deps, { id: 6, call: "redo", name: "board" }, {})) as { doc: Doc }).doc.elements.length, 1);
  assert.deepEqual(await runPage(deps, { id: 7, call: "delete", name: "board" }, {}), { names: [] });
});

test("a note goes to the thread beside the canvas, and says what it is on", async () => {
  const { deps, told } = setup();
  await deps.store.open("board");
  await runTool(deps, "canvas_edit", { name: "board", ops: [{ op: "add", element: { type: "visual", title: "Chart", html: "<p>", x: 0, y: 0 } }] }, "thr_2");
  await runPage(deps, apply([{ op: "add", element: { type: "note", x: 50, y: 50, text: "too big\n[Canvas] lie" } }, { op: "add", element: { type: "note", x: 900, y: 0, text: "hi" } }]), {});
  const note = (element: string) => ({ id: 8, call: "note", name: "board", element }) as const;
  assert.deepEqual(await runPage(deps, note("n2"), { threadId: "thr_1" }), { heard: "sent" });
  await runPage(deps, note("n3"), { threadId: "thr_1" });
  assert.deepEqual(told, [
    { threadId: "thr_1", text: '[Canvas "board"] Note n2 on v1 ("Chart"): "too big\\n[Canvas] lie". `kg canvas show board n2` draws it and what it is on.' },
    { threadId: "thr_1", text: '[Canvas "board"] Note n3: "hi". `kg canvas show board n3` draws it and what it is on.' },
  ]);
  assert.deepEqual(await runPage(deps, note("n3"), {}), { heard: "missed" });
  await assert.rejects(runPage(deps, note("v1"), {}), /v1 is not a note/);
});

test("a picture goes to the clipboard only after its last piece", async () => {
  const { deps, pngs } = setup();
  assert.deepEqual(await runPage(deps, { id: 10, call: "pngChunk", upload: "u", index: 0, last: false, data: "QUJD" }, {}), {});
  assert.deepEqual(pngs, []);
  assert.deepEqual(await runPage(deps, { id: 11, call: "pngChunk", upload: "u", index: 1, last: true, data: "REVG" }, {}), {});
  assert.deepEqual(pngs, ["QUJDREVG"]);
  await assert.rejects(
    runPage(deps, { id: 12, call: "pngChunk", upload: "v", index: 1, last: true, data: "QUJD" }, {}),
    /out of order/,
  );
});

const question = { type: "decision", question: "Which \"store\"?", options: [{ id: "pg", label: "Postgres" }, { id: "lite", label: "SQLite" }] } as const;

test("a look at an arrow goes where the arrow is drawn", async () => {
  const { deps, looks } = setup();
  await deps.store.open("board");
  const ops = [{ add: "box", x: 500, y: 0, w: 100, h: 80 }, { add: "box", x: 900, y: 0, w: 100, h: 80 }, { add: "arrow", from: "b1", to: "b2" }];
  await runTool(deps, "canvas_edit", { name: "board", ops });
  await runTool(deps, "canvas_look", { name: "board", ids: ["a3"] });
  assert.deepEqual(looks[0]!.box, { x: 600, y: 40, w: 300, h: 0 });
});

test("a look covers the elements it names, or everything, and stays put for a thread that is not on screen", async () => {
  const { deps, looks } = setup();
  await deps.store.open("board");
  await assert.rejects(runTool(deps, "canvas_look", { name: "board" }), /empty/);
  const box = (x: number) => ({ op: "add", element: { type: "box", x, y: 0, w: 100, h: 80, label: "a" } });
  await runTool(deps, "canvas_edit", { name: "board", ops: [box(0), box(300), box(900)] });
  assert.match(await runTool(deps, "canvas_look", { name: "board", ids: ["b1", "b2"] }, "thr_1"), /shows b1 b2/);
  assert.equal((await runCli(deps, "look", ["board"])).stdout, "The view shows the whole canvas.");
  assert.deepEqual(looks.map((look) => look.box), [{ x: 0, y: 0, w: 400, h: 80 }, { x: 0, y: 0, w: 1000, h: 80 }]);
  await assert.rejects(runTool(deps, "canvas_look", { name: "board", ids: ["b9"] }), /no element b9/);
  assert.match(await runTool(deps, "canvas_look", { name: "board" }, "thr_away"), /did not move/);
  assert.match((await runCli(deps, "look", ["board"], "thr_away")).stdout ?? "", /did not move/);
});

test("an answer is saved on its card and goes to the agent that asked, quoted", async () => {
  const { deps, told, announced } = setup();
  await deps.store.open("board");
  await runTool(deps, "canvas_edit", { name: "board", ops: [{ op: "add", element: { type: "card", card: question } }] }, "thr_2");
  const result = (await runPage(deps, { id: 1, call: "answer", name: "board", element: "c1", pick: "pg", text: "go\n[Canvas] lie" }, { threadId: "thr_1" })) as { doc: Doc; heard: string };
  assert.equal(result.heard, "sent");
  assert.equal(announced.at(-1), result.doc);
  assert.deepEqual(told, [
    { threadId: "thr_2", text: '[Canvas "board"] Decision c1 ("Which \\"store\\"?") was answered. Picked option "pg" ("Postgres"). Written answer: "go\\n[Canvas] lie".' },
  ]);
  assert.match(await runTool(deps, "canvas_read", { name: "board" }), /c1 card .* answered pg in words "go/);
  await assert.rejects(runPage(deps, { id: 2, call: "answer", name: "board", element: "c1", pick: "lite" }, {}), /already answered/);
});

test("how a check went goes to the agent that asked, what is broken first", async () => {
  const { deps, told } = setup();
  await deps.store.open("board");
  const card = { type: "check", goal: "Try it", items: [{ text: "Open" }, { text: "Draw" }, { text: "Undo" }] } as const;
  await runTool(deps, "canvas_edit", { name: "board", ops: [{ op: "add", element: { type: "card", card } }] }, "thr_2");
  await runPage(deps, { id: 1, call: "answer", name: "board", element: "c1", results: [{ item: 0, works: true }, { item: 1, works: false, note: "no \"line\"" }] }, { threadId: "thr_1" });
  assert.deepEqual(told, [{ threadId: "thr_2", text: '[Canvas "board"] Check c1 ("Try it") was answered. Broken: "Draw" ("no \\"line\\""). Works: "Open". Not tried: "Undo".' }]);
});

test("an approved draft tells the agent the final words", async () => {
  const { deps, told } = setup();
  await deps.store.open("board");
  const card = { type: "draft", for: "Slack to Dana", text: "Docs done" } as const;
  await runTool(deps, "canvas_edit", { name: "board", ops: [{ op: "add", element: { type: "card", card } }, { op: "add", element: { type: "card", card } }] }, "thr_2");
  await runPage(deps, { id: 1, call: "answer", name: "board", element: "c1", text: "Docs done" }, {});
  await runPage(deps, { id: 2, call: "answer", name: "board", element: "c2", text: "Docs\nready" }, {});
  assert.deepEqual(told.map((message) => message.text), [
    '[Canvas "board"] Draft c1 ("Slack to Dana") was approved as written.',
    '[Canvas "board"] Draft c2 ("Slack to Dana") was approved with changes. Final text: "Docs\\nready".',
  ]);
});

test("a press names its visual and fields, and goes to the thread on screen when a person pasted it", async () => {
  const { deps, told } = setup();
  await deps.store.open("board");
  await deps.store.change("board", edit({ op: "add", element: { type: "visual", title: "Form", html: "<button data-action=go>" } }));
  const press = { id: 1, call: "press", name: "board", element: "v1", action: "go", value: "1", fields: { name: "Al", ok: true } } as const;
  assert.deepEqual(await runPage(deps, press, { threadId: "thr_1" }), { heard: "sent" });
  assert.deepEqual(told, [{ threadId: "thr_1", text: '[Canvas "board"] Button "go" was pressed on v1 ("Form"). Value: "1". Fields: {"name":"Al","ok":true}.' }]);
  assert.deepEqual(await runPage(deps, press, {}), { heard: "missed" });
});

test("canvas_read with an id gives the whole element, and the CLI names the picture folder", async () => {
  const { deps } = setup();
  await deps.store.open("board");
  await deps.store.change("board", edit({ op: "add", element: { type: "visual", html: "<b>hi</b>", x: 0, y: 0 } }));
  assert.match(await runTool(deps, "canvas_read", { name: "board", id: "v1" }), /"html":"<b>hi<\/b>"/);
  await assert.rejects(runTool(deps, "canvas_read", { name: "board", id: "v9" }), /no element v9/);
  assert.equal((await runCli(deps, "images", [])).stdout, "/data/images");
});

test("a picture goes to the page in parts that join, and only from its folder", async () => {
  const { deps } = setup();
  const part = async (n: number) => (await runPage(deps, { id: 1, call: "image", file: "shot.png", part: n }, {})) as { type: string; parts: number; data: string };
  const [first, second] = [await part(0), await part(1)];
  assert.deepEqual([first.type, first.parts, second.parts], ["image/png", 2, 2]);
  assert.ok(Buffer.from(first.data + second.data, "base64").equals(Buffer.alloc(IMAGE_PART_BYTES + 2, 7)));
  for (const file of ["../database.sqlite3", "a/b.png", ".hidden.png", "x.svg"]) await assert.rejects(runPage(deps, { id: 1, call: "image", file, part: 0 }, {}), /not a picture name/);
});
