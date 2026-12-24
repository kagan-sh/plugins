// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { panelController } = await import("./web-panel.js");

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a refresh requested while an action is busy runs once when it ends", async () => {
  const state = { busy: false, error: "", attached: true };
  let refreshes = 0;
  let release = () => {};
  let panel;
  panel = panelController({
    panel: "board",
    state,
    snapshot: () => ({ rev: refreshes }),
    refresh: async () => {
      refreshes += 1;
      if (refreshes === 1) await new Promise((resolve) => { release = () => resolve(undefined); });
    },
  });
  const action = panel.act(async () => {});
  await flush();
  assert.equal(state.busy, true);
  assert.equal(refreshes, 1, "the action's own refresh is running");
  panel.scheduleRefresh();
  panel.scheduleRefresh();
  release();
  const result = await action;
  await flush();
  assert.equal(result.ok, true);
  assert.equal(state.busy, false);
  assert.equal(refreshes, 2, "the lost refresh ran once after the action ended");
});

test("a state too large for one message does not stop the next one", async () => {
  const posts = await import("./test/support/kagan-panel.js");
  posts.reset();
  const state = { busy: false, error: "", attached: true };
  let text = "Ж".repeat(700_000);
  const controller = panelController({ panel: "board", state, snapshot: () => ({ text }), refresh: async () => {} });
  posts.state.fail = true;
  controller.schedulePush();
  await flush();
  assert.equal(state.attached, true, "the page is still open");
  text = "small";
  posts.state.fail = false;
  controller.scheduleRefresh();
  await flush();
  assert.equal(posts.state.posts.at(-1).message.state.text, "small");
  posts.state.fail = true;
  controller.schedulePush();
  await flush();
  assert.equal(state.attached, false, "a closed page is left alone");
  posts.reset();
});

test("an action that waited leaves the last action's error and note on screen", async () => {
  const state = { busy: false, error: "", attached: true };
  let note = "";
  const controller = panelController({ panel: "board", state, snapshot: () => ({}), refresh: async () => { state.error = ""; }, before: () => { note = ""; } });
  await controller.act(async () => { throw new Error("gh exploded"); });
  note = "Moved, but the thread still runs";
  assert.equal((await controller.act(async () => {}, { keepMessages: true })).ok, true);
  assert.equal(state.error, "gh exploded");
  assert.equal(note, "Moved, but the thread still runs");
  await controller.act(async () => {});
  assert.equal(state.error, "");
  assert.equal(note, "");
});
