// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { checkCounts, checkRollup, compactCheckRollup } from "./checks.js";

test("GitHub check rollups count once per conclusion", () => {
  assert.deepEqual(checkCounts([
    { conclusion: "SUCCESS" }, { conclusion: "NEUTRAL" }, { conclusion: "SKIPPED" },
    { conclusion: "FAILURE" }, { conclusion: "CANCELLED" }, { conclusion: "TIMED_OUT" }, { conclusion: "ERROR" },
    { status: "IN_PROGRESS" }, { state: "PENDING" },
  ]), { passed: 3, failed: 4, pending: 2 });
  assert.deepEqual(checkCounts([]), { passed: 0, failed: 0, pending: 0 });
  assert.deepEqual(checkCounts(undefined), { passed: 0, failed: 0, pending: 0 });
});

test("checkRollup returns total, categorized counts, named items and compact pending/failed names", () => {
  const rollup = checkRollup([
    { name: "typecheck", conclusion: "SUCCESS" },
    { name: "docs", conclusion: "SKIPPED" },
    { name: "lint", conclusion: "FAILURE" },
    { context: "deploy/preview", state: "PENDING" },
    { name: "e2e", status: "IN_PROGRESS", conclusion: "" },
  ]);
  assert.deepEqual(rollup, {
    total: 5,
    passed: 1,
    pending: 2,
    failed: 1,
    skipped: 1,
    items: [
      { name: "typecheck", state: "passed" },
      { name: "docs", state: "skipped" },
      { name: "lint", state: "failed" },
      { name: "deploy/preview", state: "pending" },
      { name: "e2e", state: "pending" },
    ],
  });
  assert.deepEqual(compactCheckRollup(rollup), {
    total: 5,
    passed: 1,
    pending: 2,
    failed: 1,
    skipped: 1,
    pendingNames: ["deploy/preview", "e2e"],
    failedNames: ["lint"],
  });
});
