import { test } from "node:test";
import assert from "node:assert/strict";

import { canCopyImage, modKey } from "./platform.ts";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)";

test("the image copy is offered where the clipboard takes a PNG", () => {
  assert.equal(canCopyImage(MAC), true);
  assert.equal(canCopyImage(WINDOWS), true);
  assert.equal(canCopyImage(LINUX), false);
  assert.equal(canCopyImage(""), true);
});

test("the hint on screen names the command key of the system", () => {
  assert.equal(modKey(MAC), "⌘");
  assert.equal(modKey(WINDOWS), "Ctrl");
  assert.equal(modKey(LINUX), "Ctrl");
});
