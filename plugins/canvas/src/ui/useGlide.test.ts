import { test } from "node:test";
import assert from "node:assert/strict";

import { between } from "./useGlide.ts";

test("a glide starts and ends exactly, and keeps the middle of the screen on a straight line", () => {
  const size = { w: 800, h: 600 };
  const from = { x: 0, y: 0, scale: 1 };
  const to = { x: 1000, y: 500, scale: 0.25 };
  assert.deepEqual(between(from, to, 0, size), from);
  assert.equal(between(from, to, 1, size), to);
  const half = between(from, to, 0.5, size);
  assert.equal(half.scale, 0.5);
  assert.deepEqual([half.x + 400 / half.scale, half.y + 300 / half.scale], [(400 + 2600) / 2, (300 + 1700) / 2]);
});
