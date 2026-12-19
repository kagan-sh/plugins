// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

const stub = new URL("./test-support/kagan.js", import.meta.url).href;
const fsStub = new URL("./test-support/fs-promises.js", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "kagan/files" || specifier === "kagan/host" || specifier === "kagan/panel") {
      return { url: stub, shortCircuit: true };
    }
    if (specifier === "fs/promises") return { url: fsStub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

/** @type {any} */
const g = globalThis;
let caseId = 0;

/**
 * @param {string} plansDir
 */
function fakes(plansDir) {
  const files = {
    active: new Set(),
    watchCalls: [],
    unwatchCalls: [],
    pending: [],
    /** @type {((paths: string[]) => void) | null} */
    waiter: null,
    /** @param {string} path */
    watch(path) {
      this.watchCalls.push(path);
      this.active.add(path);
      return Promise.resolve();
    },
    /** @param {string} path */
    unwatch(path) {
      this.unwatchCalls.push(path);
      this.active.delete(path);
    },
    changed() {
      if (this.pending.length) return Promise.resolve(this.pending.shift());
      return new Promise(resolve => {
        this.waiter = resolve;
      });
    },
    /** @param {string[]} paths */
    report(paths) {
      if (this.waiter) {
        const resolve = this.waiter;
        this.waiter = null;
        resolve(paths);
      } else {
        this.pending.push(paths);
      }
    },
  };
  const host = {
    threadId: "t1",
    /** @type {(() => void)[]} */
    contextWaiters: [],
    context() {
      return { threadId: this.threadId };
    },
    settings() {
      return { plansDir };
    },
    onContextChanged() {
      return new Promise(resolve => {
        this.contextWaiters.push(resolve);
      });
    },
    /** @param {string} id */
    switchThread(id) {
      this.threadId = id;
      for (const resolve of this.contextWaiters.splice(0)) resolve();
    },
    /** @param {string} _url */
    async openUrl(_url) {},
  };
  const panel = {
    /** @type {{ id: string, message: any }[]} */
    posts: [],
    /**
     * @param {string} id
     * @param {unknown} message
     */
    post(id, message) {
      this.posts.push({ id, message });
      return Promise.resolve();
    },
  };
  return { files, host, panel };
}

/** @param {ReturnType<typeof fakes>} fake */
async function load(fake) {
  g.__timelineFake = fake;
  return import(new URL(`./panel.js?case=${++caseId}`, import.meta.url).href);
}

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), "timeline-panel-"));
  const plans = join(dir, "plans");
  await mkdir(plans);
  process.dataDir = dir;
  return { dir, plans, file: join(plans, "timeline.json") };
}

/**
 * @param {string} file
 * @param {string} title
 */
async function writeTimeline(file, title) {
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      title,
      destination: "Done",
      steps: [{ id: "one", name: "One", status: "now" }],
      decisions: [],
    }),
  );
}

/**
 * @param {() => boolean} check
 * @param {string} label
 */
async function until(check, label) {
  for (let i = 0; i < 1000; i += 1) {
    if (check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("the watch re-arms after the parent folder is deleted and recreated", async (t) => {
  const { dir, plans, file } = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeTimeline(file, "First");
  await writeFile(join(dir, "links.json"), JSON.stringify({ t1: file }));
  const fake = fakes(plans);
  const panel = await load(fake);
  void panel.watch();
  const first = await panel.message({ type: "state" });
  assert.equal(first.title, "First");
  assert.deepEqual([...fake.files.active], [file]);

  await rm(plans, { recursive: true, force: true });
  fake.files.active.delete(file);
  fake.files.report([file]);
  await until(() => fake.panel.posts.some(p => p.message?.kind === "error"), "the error notice");
  assert.deepEqual([...fake.files.active], []);
  assert.ok(fake.files.unwatchCalls.includes(file));

  await mkdir(plans);
  await writeTimeline(file, "Second");
  const second = await panel.message({ type: "state" });
  assert.equal(second.title, "Second");
  assert.deepEqual([...fake.files.active], [file]);
  assert.equal(fake.files.watchCalls.length, 2);
});

test("a reported file change reloads even when mtime is unchanged", async (t) => {
  const { dir, plans, file } = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeTimeline(file, "Alpha");
  const fixed = new Date("2026-12-17T12:00:00.000Z");
  await utimes(file, fixed, fixed);
  await writeFile(join(dir, "links.json"), JSON.stringify({ t1: file }));
  const fake = fakes(plans);
  const panel = await load(fake);
  void panel.watch();
  const first = await panel.message({ type: "state" });
  assert.equal(first.title, "Alpha");
  const before = await stat(file);
  assert.equal(fake.panel.posts.length, 0);

  await writeTimeline(file, "Bravo");
  await utimes(file, fixed, fixed);
  const after = await stat(file);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  fake.files.report([file]);
  await until(() => fake.panel.posts.length > 0, "the page update");
  assert.equal(fake.panel.posts.at(-1).message.title, "Bravo");
});

test("keepWatch follows a link change and a thread change", async (t) => {
  const { dir, plans, file } = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const other = join(plans, "other.json");
  const third = join(plans, "third.json");
  await writeTimeline(file, "One");
  await writeTimeline(other, "Two");
  await writeTimeline(third, "Three");
  const links = join(dir, "links.json");
  await writeFile(links, JSON.stringify({ t1: file, t2: third }));
  const fake = fakes(plans);
  const panel = await load(fake);
  void panel.watch();
  const first = await panel.message({ type: "state" });
  assert.equal(first.title, "One");
  assert.deepEqual([...fake.files.active], [file]);

  await writeFile(links, JSON.stringify({ t1: other, t2: third }));
  const second = await panel.message({ type: "state" });
  assert.equal(second.title, "Two");
  assert.deepEqual([...fake.files.active], [other]);
  assert.ok(fake.files.unwatchCalls.includes(file));

  fake.host.switchThread("t2");
  await until(() => fake.panel.posts.some(p => p.message.title === "Three"), "the thread's timeline");
  assert.deepEqual([...fake.files.active], [third]);
  assert.ok(fake.files.unwatchCalls.includes(other));
});
