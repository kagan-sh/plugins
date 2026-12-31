// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const busy = await import("./busy.js");
const threads = await import("./test/support/kagan-threads.js");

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

test("busy.seed recognizes unprefixed wire event names from thread history", async () => {
  threads.state.eventsByThread.clear();
  const running = [
    { id: `seed_started_${Math.random().toString(36).slice(2, 8)}` },
    { id: `seed_ended_${Math.random().toString(36).slice(2, 8)}` },
    { id: `seed_waiting_${Math.random().toString(36).slice(2, 8)}` },
    { id: `seed_idle_${Math.random().toString(36).slice(2, 8)}` },
  ];
  const [started, ended, waiting, idle] = running;
  threads.addEvent(started.id, { type: "turn.started" });
  threads.addEvent(ended.id, { type: "turn.started" });
  threads.addEvent(ended.id, { type: "turn.ended" });
  busy.record("thread.turn.started", waiting.id);
  threads.addEvent(waiting.id, { type: "waiting" });
  busy.record("thread.turn.started", idle.id);
  threads.addEvent(idle.id, { type: "idle" });

  await busy.seed(running);

  assert.equal(busy.isBusy(started.id), true, "turn.started marks busy");
  assert.equal(busy.isBusy(ended.id), false, "turn.ended marks idle");
  assert.equal(busy.isBusy(waiting.id), false, "waiting clears busy");
  assert.equal(busy.isBusy(idle.id), false, "idle clears busy");
});
