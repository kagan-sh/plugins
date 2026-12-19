// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const busy = await import("./busy.js");

test("busy follows turn events, whichever spelling the event arrives in", () => {
  assert.equal(busy.record("thread.turn.started", "x"), true);
  assert.equal(busy.isBusy("x"), true);
  assert.equal(busy.record("turn.started", "x"), false, "a repeat changes nothing");
  assert.equal(busy.record("turn.ended", "x"), true);
  assert.equal(busy.isBusy("x"), false);
  busy.record("thread.turn.started", "y");
  busy.record("thread.exited", "y");
  assert.equal(busy.isBusy("y"), false);
});
