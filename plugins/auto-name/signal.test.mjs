import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { proposeTitle } from "./name.js";
import { stripCodeAndNoise } from "./text.js";

// signal.js reads a thread through kagan. These fakes answer the four calls.
const THREADS_STUB = `
export const state = { files: [], events: [], branch: null, path: null, project: "auto-name", failReads: false };
const fail = () => { if (state.failReads) throw new Error("host is down"); };
export async function changes() { fail(); return { files: state.files }; }
export async function events(id, opts) {
  fail();
  return opts && opts.order === "desc" ? [...state.events].reverse() : [...state.events];
}
export async function environment() { fail(); return { branch: state.branch, path: state.path }; }
export async function project() { fail(); return { name: state.project }; }
`;

const HOST_STUB = `
export const state = { logs: [] };
export function log(level, message) { state.logs.push({ level, message }); }
`;

const LOADER = `
const map = {
  "kagan/host": "./kagan-host.mjs",
  "kagan/threads": "./kagan-threads.mjs",
};
export async function resolve(specifier, context, nextResolve) {
  const target = map[specifier];
  if (target) return { url: new URL(target, import.meta.url).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
`;

/** @type {string} */
let sandbox;
/** @type {Record<string, any>} */
let signal;
/** @type {Record<string, any>} */
let threads;

before(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "auto-name-signal-"));
  await writeFile(join(sandbox, "loader.mjs"), LOADER.trim());
  await writeFile(join(sandbox, "kagan-threads.mjs"), THREADS_STUB.trim());
  await writeFile(join(sandbox, "kagan-host.mjs"), HOST_STUB.trim());
  register(pathToFileURL(join(sandbox, "loader.mjs")).href);
  threads = await import(pathToFileURL(join(sandbox, "kagan-threads.mjs")).href);
  signal = await import("./signal.js");
});

after(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

const thread = {
  id: "thr_1",
  projectId: "proj_1",
  environmentId: "env_1",
  title: "agent",
  visibility: "visible",
};

function reset() {
  threads.state.files = [];
  threads.state.events = [];
  threads.state.branch = null;
  threads.state.path = null;
  threads.state.project = "auto-name";
  threads.state.failReads = false;
}

test("keeps only what was said out of the evidence", async () => {
  reset();
  threads.state.events = [
    { type: "message", data: { role: "user", text: "fix the canvas panel crash" } },
    { type: "tool", data: { name: "web_search" } },
    { type: "file.changed", data: { path: "canvas/panel.js" } },
    { type: "notice", data: { severity: "info", text: "Turn hooks are off: follows spinner" } },
  ];

  const got = await signal.gatherSignal(thread);

  assert.equal(got.prompt, "fix the canvas panel crash");
  assert.ok(got.goal.includes("fix the canvas panel crash"));
  assert.ok(!got.goal.some((l) => l.includes("Turn hooks")), "host notices must not enter goal");
  assert.ok(!got.goal.includes("web_search"), "tool names must not enter goal");
  assert.ok(!got.goal.includes("canvas/panel.js"), "raw file paths must not enter goal");
  assert.deepEqual(got.paths, ["canvas/panel.js"]);
  assert.equal(got.eventsRead, true);
});

test("does not take an agent's or role-less message for the person's prompt", async () => {
  reset();
  threads.state.events = [
    { type: "message", data: { role: "assistant", text: "I will look at the canvas panel" } },
    { type: "message", data: { text: "System prompt without role" } },
    null,
    { type: "message", data: { role: "user", text: "fix the canvas panel crash" } },
  ];

  const got = await signal.gatherSignal(thread);

  assert.equal(got.prompt, "fix the canvas panel crash");
  assert.ok(!got.goal.includes("I will look at the canvas panel"));
  assert.ok(!got.goal.includes("System prompt without role"));
});

test("does not repeat a path it saw twice across POSIX and Windows forms", async () => {
  reset();
  threads.state.files = [
    { path: "canvas\\panel.js" },
    null,
    { path: "./canvas/panel.js", oldPath: "canvas/old.js" },
  ];
  threads.state.events = [{ type: "file.changed", data: { path: "canvas/panel.js" } }];

  const got = await signal.gatherSignal(thread);

  assert.deepEqual(got.paths, ["canvas/panel.js", "canvas/old.js"]);
});

test("reads the branch and folder only on a deep sweep", async () => {
  reset();
  threads.state.branch = "feat/canvas-panel-crash";
  threads.state.path = "/work/auto-name";

  const soft = await signal.gatherSignal(thread);
  assert.ok(!soft.recent.join("\n").includes("canvas panel crash"));

  const deep = await signal.gatherSignal(thread, { deep: true });
  const lines = deep.recent.join("\n");
  assert.ok(lines.includes("feat canvas panel crash"));
  assert.ok(lines.includes("auto name"));
  assert.equal(deep.project, "auto-name");
});

test("leaves a trunk branch and a generated folder out", async () => {
  reset();
  threads.state.branch = "refs/heads/development";
  threads.state.path = "/data/worktrees/thr_ab12cd34";

  const deep = await signal.gatherSignal(thread, { deep: true });

  const lines = deep.recent.join("\n");
  assert.ok(!lines.includes("development"));
  assert.ok(!lines.includes("thr"));
});

test("reads a question's answer as evidence and ignores declined questions", async () => {
  reset();
  threads.state.events = [
    { type: "answered", data: { title: "Install auto-name 0.3.0 (dev.kagan.auto-name)", option: "yes" } },
    { type: "answered", data: { title: "Which store?", option: "other", text: "use sqlite queue" } },
    { type: "answered", data: { title: "Deploy billing migration now?", option: "no", text: "No" } },
  ];

  const got = await signal.gatherSignal(thread);

  assert.ok(got.prompt.includes("auto-name"), got.prompt);
  assert.ok(got.prompt.includes("use sqlite queue"), got.prompt);
  assert.ok(!got.prompt.includes("Deploy billing"), "declined question must not enter prompt");
  assert.ok(got.goal.join("\n").includes("auto-name"), got.goal.join("\n"));
});

test("answers nothing and marks eventsRead false when the host reads fail", async () => {
  reset();
  threads.state.failReads = true;
  const got = await signal.gatherSignal(thread, { deep: true });
  assert.deepEqual(got, {
    goal: [],
    recent: [],
    prompt: "",
    paths: [],
    project: "",
    eventsRead: false,
  });
  threads.state.failReads = false;
});

test("keeps the project name out of the evidence when it is Personal", async () => {
  reset();
  threads.state.project = "Personal";

  const deep = await signal.gatherSignal(thread, { deep: true });

  assert.ok(!deep.goal.join("\n").includes("Personal"));
});

test("caps a long message and keeps its start and end", async () => {
  reset();
  const filler = "the and of to in a is for with on that this it ".repeat(40);
  const long = `We are in a large monorepo. ${filler}\nPlease add an audit log viewer.`;
  threads.state.events = [{ type: "message", data: { role: "user", text: long } }];

  const got = await signal.gatherSignal(thread);

  assert.ok(got.prompt.length <= 2400, `prompt length ${got.prompt.length}`);
  assert.ok(got.goal[0].length <= 1000, `goal line length ${got.goal[0].length}`);
  assert.ok(got.prompt.startsWith("We are in a large monorepo"));
  assert.ok(got.prompt.includes("audit log viewer"), "the end of a long message is kept");
});

test("caps a long message without cutting a word", async () => {
  reset();
  const first = "focusTerminal leaves settings alone when the window closes and the session guard keeps running";
  const last = "the terminal never follows Escape while the panel stays open and the user types";
  const long = `${first} ${"padding words here ".repeat(120)}${last}`;
  threads.state.events = [{ type: "message", data: { role: "user", text: long } }];

  const got = await signal.gatherSignal(thread);

  assert.ok(got.goal[0].length <= 1000, `goal line length ${got.goal[0].length}`);
  for (const piece of got.goal[0].split(/\s+/).filter(Boolean)) {
    assert.ok(
      new RegExp(`(^|[^a-z0-9])${piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`, "i").test(long),
      `“${piece}” is not a whole word of the message`,
    );
  }
  assert.ok(!got.goal[0].includes(" … "), "the ends are joined by a line break, not an ellipsis");
});

test("caps a long message and the total evidence it keeps", async () => {
  reset();
  const long = "canvas panel crash when resizing the sketch surface " + "filler words here ".repeat(500);
  threads.state.events = [{ type: "message", data: { role: "user", text: long } }];

  const got = await signal.gatherSignal(thread);

  assert.ok(got.prompt.length <= 2400, `prompt length ${got.prompt.length}`);
  assert.ok(got.goal[0].length <= 1000, `goal line length ${got.goal[0].length}`);
  assert.ok(got.prompt.startsWith("canvas panel crash"));
});

test("caps evidence across many messages", async () => {
  reset();
  threads.state.events = Array.from({ length: 30 }, (_, i) => ({
    type: "message",
    data: { role: "user", text: `canvas panel crash topic ${i} ` + "details here ".repeat(60) },
  }));

  const got = await signal.gatherSignal(thread);

  const spent = got.goal.join("").length + got.recent.join("").length;
  assert.ok(got.prompt.length <= 2400, `prompt length ${got.prompt.length}`);
  assert.ok(spent <= 3200, `goal+recent length ${spent}`);
});

test("caps changed paths at sixty", async () => {
  reset();
  threads.state.files = Array.from({ length: 200 }, (_, i) => ({ path: `src/file-${i}.js` }));

  const got = await signal.gatherSignal(thread);

  assert.equal(got.paths.length, 60);
});

test("skips ignored changed paths before the cap", async () => {
  reset();
  const ignored = Array.from({ length: 80 }, (_, i) => ({
    path: i % 2 ? `node_modules/pkg-${i}/index.js` : `package-lock.json`,
  }));
  threads.state.files = [...ignored, { path: "src/exchange/rate-cache.go" }];

  const got = await signal.gatherSignal(thread);

  assert.deepEqual(got.paths, ["src/exchange/rate-cache.go"]);
});

/** The title a person's one message gives, by way of the clipped evidence. */
async function titleOf(text) {
  reset();
  threads.state.events = [{ type: "message", data: { role: "user", text } }];
  const got = await signal.gatherSignal(thread);
  return proposeTitle({ goal: got.goal, recent: got.recent, paths: got.paths }).title;
}

test("keeps a short task beside a long unbroken paste", async () => {
  const blob = "QWxhZGRpbjpvcGVuIHNlc2FtZQ".repeat(80);
  assert.equal(
    await titleOf(
      `fix the safari login redirect loop\n${blob}\nkeep the change small and please add a regression test`,
    ),
    "safari login redirect loop",
  );
});

test("keeps a long message written without spaces", async () => {
  const filler = "これはとても長い説明です。".repeat(120);
  assert.equal(await titleOf(`safariのloginがredirectを繰り返します。${filler}`), "safari login redirect");
});

test("a cut through a code fence keeps the words after it", async () => {
  const intro = "the and of to in a is for with on that this it ".repeat(14).slice(0, 640);
  const code = Array.from({ length: 30 }, (_, i) => `const widget${i} = factory();`).join("\n");
  const task = "find the duplicate push notification registration on android";
  for (const fence of ["```", "~~~"]) {
    assert.equal(await titleOf(`${intro}\n${fence}js\n${code}\n${fence}\n${task}`), "duplicate push notification");
  }
});

test("a fence that opens before the cut and closes inside it does not hide the end", async () => {
  const code = Array.from({ length: 30 }, (_, i) => `const widget${i} = factory();`).join("\n");
  const filler = "the and of to in a is for with on that this it ".repeat(20);
  const task = "find the duplicate push notification registration on android";
  assert.equal(
    await titleOf(`here it is\n\`\`\`js\n${code}\n\`\`\`\n${filler}\n${task}`),
    "duplicate push notification",
  );
});

test("a cut through a code fence keeps code out of the name", async () => {
  const code = Array.from({ length: 60 }, (_, i) => `const widget${i} = factoryBuilder();`).join("\n");
  reset();
  threads.state.events = [
    { type: "message", data: { role: "user", text: `the invoice export is slow\n\`\`\`js\n${code}\n\`\`\`` } },
  ];

  const got = await signal.gatherSignal(thread);

  assert.ok(got.goal[0].length <= 1000, `goal line length ${got.goal[0].length}`);
  assert.equal(stripCodeAndNoise(got.goal[0]), "the invoice export is slow");
});

test("the two ends of a long message do not join into one name", async () => {
  const filler = "the and of to in a is for with on that this it ".repeat(40);
  const title = await titleOf(`invoice ${filler} scheduler`);
  assert.ok(!/invoice scheduler/.test(title ?? ""), `got “${title}”`);
});

test("keeps ignored files out of the event paths", async () => {
  reset();
  threads.state.events = [
    { type: "file.changed", data: { path: "node_modules/pkg/index.js" } },
    { type: "file.predicted", data: { path: "package-lock.json" } },
    { type: "file.changed", data: { path: "src/rate-cache.go" } },
  ];

  const got = await signal.gatherSignal(thread);

  assert.deepEqual(got.paths, ["src/rate-cache.go"]);
});

test("a short task after two long messages is still evidence", async () => {
  const filler = "it was the same as before and we did not see any of that ".repeat(30);
  const said = [filler, filler, "fix the safari login redirect loop", "the safari login redirect loop also hits firefox"];
  for (const cut of [600, 601, 700, 990, 1500]) {
    reset();
    threads.state.events = said.map((text, i) => ({
      type: "message",
      data: { role: "user", text: i < 2 ? text.slice(0, cut + i * 7) : text },
    }));

    const got = await signal.gatherSignal(thread);

    const lines = [...got.goal, ...got.recent];
    assert.ok(lines.includes(said[2]) && lines.includes(said[3]), `the task is whole at ${cut}`);
    assert.ok(got.goal.join("\n").length <= 1200 && got.recent.join("\n").length <= 600);
    assert.match(proposeTitle(got).title, /safari login redirect/);
  }
});

test("a short task after small talk and other messages is still evidence", async () => {
  const talk = ["hi there", "are you ready", "ok lets go", "one more thing", "thanks", "check it again", "yes do that", "try it once more", "good", "next one"];
  const task = ["fix the safari login redirect loop", "the safari login redirect loop also hits firefox"];
  const filler = "it was the same as before and we did not see any of that ".repeat(30);
  for (const [size, count] of [[500, 1], [600, 1], [1500, 1], [1500, 5], [150, 5], [40, 25]]) {
    reset();
    const paste = Array(count).fill(filler.slice(0, size).trim());
    threads.state.events = [...talk, ...paste, ...task].map((text) => ({ type: "message", data: { role: "user", text } }));

    const got = await signal.gatherSignal(thread);

    assert.equal(got.goal.length, 10);
    assert.deepEqual(got.recent.slice(-2), task, `the task is whole behind ${count} of ${size} characters`);
    assert.ok(got.recent.join("\n").length <= 600);
  }
});

test("short messages use all the room left for recent lines", async () => {
  reset();
  const said = Array.from({ length: 13 }, (_, i) => `message ${i} ${"about the export table ".repeat(8)}`.slice(0, 180 + (i % 3)).trim());
  threads.state.events = [...Array(10).fill("ok go on"), ...said].map((text) => ({ type: "message", data: { role: "user", text } }));

  const got = await signal.gatherSignal(thread);

  assert.deepEqual(got.recent, said.slice(-3));
});

test("a long last message leaves room for the short task before it", async () => {
  reset();
  const task = "fix the safari login redirect loop";
  const paste = "it was the same as before and we did not see any of that ".repeat(30);
  threads.state.events = [...Array(10).fill("ok go on"), task, paste].map((text) => ({ type: "message", data: { role: "user", text } }));

  const got = await signal.gatherSignal(thread);

  assert.equal(got.recent.length, 2);
  assert.equal(got.recent[0], task);
});
