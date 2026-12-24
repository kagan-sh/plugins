import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const THREADS_STUB = `
export const state = {
  spawned: [],
  stopped: [],
  archived: [],
  waitStatus: "waiting",
  replyText: "{}",
  spawnHangs: false,
  spawnGate: null,
};
export async function spawn(opts) {
  state.spawned.push(opts);
  if (state.spawnHangs) return new Promise(() => {});
  if (state.spawnGate) await state.spawnGate;
  return { id: "thr_worker_1" };
}
export async function wait() { return state.waitStatus; }
export async function events() {
  return [
    { seq: 1, type: "message", data: { role: "user", text: "prompt" } },
    { seq: 2, type: "message", data: { role: "assistant", text: state.replyText } },
  ];
}
export async function stop(id) { state.stopped.push(id); }
export async function archive(id) { state.archived.push(id); }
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
let model;
/** @type {Record<string, any>} */
let threads;

before(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "auto-name-model-"));
  await writeFile(join(sandbox, "loader.mjs"), LOADER.trim());
  await writeFile(join(sandbox, "kagan-threads.mjs"), THREADS_STUB.trim());
  await writeFile(join(sandbox, "kagan-host.mjs"), HOST_STUB.trim());
  register(pathToFileURL(join(sandbox, "loader.mjs")).href);
  threads = await import(pathToFileURL(join(sandbox, "kagan-threads.mjs")).href);
  model = await import("./model.js");
});

after(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

function reset() {
  threads.state.spawned.length = 0;
  threads.state.stopped.length = 0;
  threads.state.archived.length = 0;
  threads.state.waitStatus = "waiting";
  threads.state.replyText = "{}";
  threads.state.spawnHangs = false;
  threads.state.spawnGate = null;
}

test("builds a compact, redacted JSON prompt with opaque aliases instead of real thread IDs", () => {
  const { prompt, aliasToId } = model.buildBatchPrompt(
    [
      {
        threadId: "thr_secret_123",
        prompt:
          "review /Users/alice/client-x/repo with API_KEY=supersecret123 and sk-abcdefghijklmnopqrstuvwxyz and https://internal.example.com/a?tok=1 for alice@example.com on 10.0.1.5",
        recent: ["feat auto name"],
        paths: ["/Users/alice/client-y/auto-name/main.js"],
      },
    ],
    4,
  );
  assert.equal(aliasToId.get("t1"), "thr_secret_123");
  assert.ok(prompt.includes('"id": "t1"'));
  assert.ok(!prompt.includes("thr_secret_123"), "real threadId must not be exposed");
  assert.ok(!prompt.includes("supersecret123"), "API key must be redacted");
  assert.ok(!prompt.includes("sk-abcdefghijklmnopqrstuvwxyz"), "sk- token must be redacted");
  assert.ok(!prompt.includes("alice@example.com"), "email must be redacted");
  assert.ok(!prompt.includes("internal.example.com"), "URL must be redacted");
  assert.ok(!prompt.includes("/Users/alice"), "home directory username must be redacted");
  assert.ok(!prompt.includes("10.0.1.5"), "IP must be redacted");
  assert.ok(prompt.includes("auto-name/main.js"));
  assert.ok(!prompt.includes("client-y"), "parent workspace path must be stripped");
  assert.ok(prompt.includes("2 to 4 words"));
});

test("parses plain, fenced, and prose-wrapped JSON and filters placeholders", () => {
  const fenced = model.parseModelTitles(
    'Here are the titles:\n```json\n{"t1": "Auto-Name Plugin QA!", "t2": "Claude Code", "t3": null, "t4": "one two three four five"}\n```',
    3,
  );
  assert.equal(fenced.get("t1"), "auto-name plugin qa");
  assert.equal(fenced.has("t2"), false, "placeholder titles are rejected");
  assert.equal(fenced.has("t3"), false);
  assert.equal(fenced.get("t4"), "one two three");
  assert.equal(model.parseModelTitles("not json at all", 4).size, 0);
});

test("spawns a hidden ACP worker with provider and model and maps opaque aliases back", async () => {
  reset();
  threads.state.replyText = JSON.stringify({ t1: "auto name plugin qa" });

  const result = await model.proposeTitlesWithModel(
    [{ threadId: "thr_1", prompt: "review auto name plugin", recent: [], paths: [] }],
    { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", maxWords: 4 },
  );

  assert.equal(result.get("thr_1"), "auto name plugin qa");
  assert.equal(threads.state.spawned.length, 1);
  assert.equal(threads.state.spawned[0].program, "opencode");
  assert.equal(threads.state.spawned[0].link, "acp");
  assert.equal(threads.state.spawned[0].visibility, "hidden");
  assert.deepEqual(threads.state.spawned[0].options, { model: "opencode-go/deepseek-v4.1-flash" });
  assert.deepEqual(threads.state.stopped, ["thr_worker_1"]);
  assert.deepEqual(threads.state.archived, ["thr_worker_1"]);
});

test("cleans up the hidden worker even when waiting times out", async () => {
  reset();
  threads.state.waitStatus = "timeout";

  await assert.rejects(
    model.proposeTitlesWithModel(
      [{ threadId: "thr_1", prompt: "review auto name plugin", recent: [], paths: [] }],
      { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", maxWords: 4 },
    ),
    /timed out/,
  );
  assert.deepEqual(threads.state.stopped, ["thr_worker_1"]);
  assert.deepEqual(threads.state.archived, ["thr_worker_1"]);
});

test("rejects a reply that is not a JSON object and still archives the worker", async () => {
  reset();
  threads.state.replyText = "I could not name these threads.";

  await assert.rejects(
    model.proposeTitlesWithModel(
      [{ threadId: "thr_1", prompt: "review auto name plugin", recent: [], paths: [] }],
      { provider: "opencode", model: "default", maxWords: 4 },
    ),
    /no titles came back/,
  );
  assert.deepEqual(threads.state.stopped, ["thr_worker_1"]);
  assert.deepEqual(threads.state.archived, ["thr_worker_1"]);
});

test("rejects a worker that exited without replying", async () => {
  reset();
  threads.state.waitStatus = "exited";
  threads.state.replyText = "";

  await assert.rejects(
    model.proposeTitlesWithModel(
      [{ threadId: "thr_1", prompt: "review auto name plugin", recent: [], paths: [] }],
      { provider: "opencode", model: "default", maxWords: 4 },
    ),
    /no titles came back/,
  );
  assert.deepEqual(threads.state.archived, ["thr_worker_1"]);
});

test("accepts an empty JSON object as a valid reply", async () => {
  reset();
  threads.state.replyText = "{}";

  const titles = await model.proposeTitlesWithModel(
    [{ threadId: "thr_1", prompt: "review auto name plugin", recent: [], paths: [] }],
    { provider: "opencode", model: "default", maxWords: 4 },
  );

  assert.equal(titles.size, 0);
  assert.deepEqual(threads.state.archived, ["thr_worker_1"]);
});

test("gives a spawn that never answers a time limit", async () => {
  reset();
  threads.state.spawnHangs = true;
  let timer;
  try {
    await assert.rejects(
      Promise.race([
        model.proposeTitlesWithModel(
          [{ threadId: "thr_1", prompt: "review auto name plugin", recent: [], paths: [] }],
          { provider: "opencode", model: "default", maxWords: 4, timeoutMs: 20 },
        ),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("spawn test stalled")), 500);
        }),
      ]),
      /did not start in time/,
    );
  } finally {
    clearTimeout(timer);
  }
});

test("archives a worker that starts after the time limit", async () => {
  reset();
  let start;
  threads.state.spawnGate = new Promise((resolve) => (start = resolve));
  await assert.rejects(
    model.proposeTitlesWithModel(
      [{ threadId: "thr_1", prompt: "review auto name plugin", recent: [], paths: [] }],
      { provider: "opencode", model: "default", maxWords: 4, timeoutMs: 20 },
    ),
    /did not start in time/,
  );
  assert.deepEqual(threads.state.archived, []);

  start();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.deepEqual(threads.state.archived, ["thr_worker_1"]);
});
