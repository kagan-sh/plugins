import { test } from "node:test";
import assert from "node:assert/strict";

import * as host from "../test/kagan-stub.mjs";
import "./main.ts";

test("a loop stopped by unload is not logged", async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  host.clear();
  host.failNext("the plugin was unloaded");
  host.failContext("the plugin was unloaded");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(host.snapshot().logs, []);
});
