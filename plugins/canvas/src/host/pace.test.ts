import { test } from "node:test";
import assert from "node:assert/strict";

import { layoutOf, layoutSteps } from "../route.ts";
import type { Element } from "../model.ts";
import { inStretches, OutOfTime } from "./pace.ts";

function* busy(count: number): Generator<void, void> {
  for (let i = 0; i < count; i++) {
    const end = Date.now() + 6;
    while (Date.now() < end);
    yield;
  }
}

/** Runs fake timers until `promise` settles, yielding between ticks so its awaiters run. */
async function drive<T>(clock: { tick(ms: number): void }, promise: Promise<T>): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  promise.then(
    (result) => {
      done = true;
      value = result;
    },
    (cause) => {
      done = true;
      failure = cause;
    },
  );
  for (let i = 0; i < 100_000 && !done; i++) {
    await Promise.resolve();
    if (!done) clock.tick(1);
  }
  if (!done) throw new Error("fake timers did not settle the work");
  if (failure !== undefined) throw failure;
  return value!;
}

test("a call after 10 minutes of quiet does not rest", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const clock = t.mock.timers;
  try {
    clock.tick(10 * 60 * 1000);
    function* one(): Generator<void, string> {
      clock.tick(1);
      yield;
      return "done";
    }
    const work = inStretches(one());
    const result = await Promise.race([work, Promise.resolve("pending")]);
    assert.equal(result, "done");
  } finally {
    t.mock.timers.reset();
  }
});

test("two calls at once share one rest budget, under 30% busy with a controlled clock", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const clock = t.mock.timers;
  try {
    let worked = 0;
    function* work(units: number): Generator<void, void> {
      for (let i = 0; i < units; i++) {
        clock.tick(8);
        worked += 8;
        yield;
      }
    }
    const started = Date.now();
    await drive(clock, Promise.all([inStretches(work(3)), inStretches(work(3))]));
    const elapsed = Date.now() - started;
    const ratio = worked / elapsed;
    assert.ok(ratio <= 0.3, `${Math.round(ratio * 100)}% busy over ${elapsed} ms`);
  } finally {
    t.mock.timers.reset();
  }
});

test("a call that joins mid-stretch does not hide the other call's time", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const clock = t.mock.timers;
  try {
    let worked = 0;
    let joined: Promise<void> | undefined;
    function* joiner(): Generator<void, void> {
      clock.tick(3);
      worked += 3;
      yield;
    }
    function* first(): Generator<void, string> {
      clock.tick(4);
      worked += 4;
      joined = inStretches(joiner());
      yield;
      return "first";
    }
    const started = Date.now();
    const result = await drive(clock, inStretches(first()));
    const elapsed = Date.now() - started;
    await joined;
    const ratio = worked / elapsed;
    assert.equal(result, "first");
    assert.ok(ratio <= 0.3, `${Math.round(ratio * 100)}% busy over ${elapsed} ms`);
  } finally {
    t.mock.timers.reset();
  }
});

test("work past its time limit stops with OutOfTime without waiting for a rest", async () => {
  const remember = Date.now;
  let now = 0;
  Date.now = () => now;
  try {
    function* slow(): Generator<void, string> {
      now += 10;
      yield;
      return "done";
    }
    await assert.rejects(inStretches(slow(), 5), OutOfTime);
  } finally {
    Date.now = remember;
  }
});

test("long work rests on a timer, so kagan does not stop the plugin", async () => {
  let others = 0;
  const other = setInterval(() => others++, 1);
  await inStretches(busy(4));
  clearInterval(other);
  assert.ok(others >= 4, `only ${others} other timers ran`);
});

test("two calls at once share one rest budget, so together they stay near 25% busy", async () => {
  let worked = 0;
  function* work(count: number): Generator<void, void> {
    for (let i = 0; i < count; i++) {
      const started = Date.now();
      const end = started + 8;
      while (Date.now() < end);
      worked += Date.now() - started;
      yield;
    }
  }
  const started = Date.now();
  await Promise.all([inStretches(work(3)), inStretches(work(3))]);
  const elapsed = Date.now() - started;
  const ratio = worked / elapsed;
  assert.ok(ratio < 0.35, `${Math.round(ratio * 100)}% busy over ${elapsed} ms`);
});

test("a drawing is laid out in small steps, and is then ready", () => {
  const box = (id: string, x: number): Element => ({ type: "box", id, x, y: 0, w: 100, h: 60 });
  const arrow = (id: string, from: string, to: string): Element => ({ type: "arrow", id, x1: 0, y1: 0, x2: 0, y2: 0, from, to });
  const elements = [box("b1", 0), box("b2", 300), box("b3", 600), arrow("a4", "b1", "b2"), arrow("a5", "b2", "b3")];
  const steps = layoutSteps(elements);
  let count = 0;
  let step = steps.next();
  for (; !step.done; step = steps.next()) count++;
  assert.ok(count >= 4, `only ${count} steps`);
  assert.equal(layoutOf(elements), step.value);
});

test("layout yields between arrow pairs and while choosing label spots", () => {
  const steps = (elements: Element[]) => {
    let count = 0;
    const it = layoutSteps(elements);
    for (let step = it.next(); !step.done; step = it.next()) count++;
    return count;
  };
  const box: Element = { type: "box", id: "b1", x: 0, y: 0, w: 100, h: 60 };
  const free = (i: number, label?: string): Element => ({ type: "arrow", id: `a${i}`, x1: 200, y1: i * 40, x2: 500, y2: i * 40, ...(label === undefined ? {} : { label }) });
  const arrows = Array.from({ length: 6 }, (_, i) => free(i + 1));
  assert.ok(steps([box, ...arrows]) >= 30, "arrow pair checks run without yielding");
  const plain = steps([box, ...Array.from({ length: 3 }, (_, i) => free(i + 1))]);
  const labelled = steps([box, ...Array.from({ length: 3 }, (_, i) => free(i + 1, "label"))]);
  assert.ok(labelled > plain, `label placement added ${labelled - plain} steps`);
});

test("layout yields for each label spot, and inside each long overlap loop", () => {
  const steps = (elements: Element[]) => {
    let count = 0;
    const it = layoutSteps(elements);
    for (let step = it.next(); !step.done; step = it.next()) count++;
    return count;
  };
  const free = (label?: string): Element => ({ type: "arrow", id: "a1", x1: 0, y1: 0, x2: 300, y2: 0, ...(label === undefined ? {} : { label }) });
  assert.equal(steps([free("hi")]) - steps([free()]), 2, "a label's segment and spot each yield");

  const box = (i: number): Element => ({ type: "box", id: `b${i}`, x: i * 1000, y: 0, w: 10, h: 10 });
  const text = (i: number): Element => ({ type: "text", id: `t${i}`, x: i * 1000, y: 0, text: "x" });
  const boxes = () => Array.from({ length: 64 }, (_, i) => box(i));
  const texts = () => Array.from({ length: 64 }, (_, i) => text(i));
  const arrow: Element = { type: "arrow", id: "a1", x1: 5000, y1: 5000, x2: 5500, y2: 5000 };
  assert.ok(steps(Array.from({ length: 65 }, (_, i) => box(i))) >= 128, "box pairs yield inside the row loop");
  assert.ok(steps(Array.from({ length: 65 }, (_, i) => text(i))) >= 193, "text pairs yield inside the row loop");
  assert.ok(steps([...boxes(), text(64)]) - steps(boxes()) >= 3, "text against boxes yields inside the box loop");
  assert.ok(steps([...boxes(), arrow]) - steps(boxes()) >= 5, "arrows against boxes yield inside the box loop");
  assert.ok(steps([...texts(), arrow]) - steps(texts()) >= 5, "arrows against texts yield inside the text loop");
});

test("the route search yields after its time slice", () => {
  const make = (): Element[] => [
    { type: "box", id: "b1", x: 0, y: 0, w: 100, h: 60 },
    { type: "box", id: "b2", x: 300, y: 0, w: 100, h: 60 },
    { type: "box", id: "b3", x: 150, y: 120, w: 100, h: 60 },
    { type: "arrow", id: "a4", from: "b1", to: "b2", x1: 0, y1: 0, x2: 0, y2: 0 },
    { type: "arrow", id: "a5", from: "b1", to: "b3", x1: 0, y1: 0, x2: 0, y2: 0 },
  ];
  const steps = (elements: Element[]) => {
    let count = 0;
    const it = layoutSteps(elements);
    for (let step = it.next(); !step.done; step = it.next()) count++;
    return count;
  };
  const calm = steps(make());
  const remember = Date.now;
  let now = 0;
  Date.now = () => (now += 5);
  try {
    assert.ok(steps(make()) > calm, "a search that passes 2 ms does not yield");
  } finally {
    Date.now = remember;
  }
});
