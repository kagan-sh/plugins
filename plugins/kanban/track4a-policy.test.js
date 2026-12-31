// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { evaluateStackWatch, WATCH_STATUSES, PR_STATES } from "./policy.js";

const MERGED_AT = "2026-01-01T00:00:00Z";

function pr(ticketId, prNumber, extra = {}) {
  return {
    ticketId,
    prNumber,
    state: "OPEN",
    mergedAt: null,
    baseBranch: "main",
    headSha: `sha_${prNumber}`,
    patchId: `patch_${prNumber}`,
    verdict: "PASS",
    verdictPatchId: `patch_${prNumber}`,
    checks: { passed: 2, failed: 0, pending: 0 },
    ...extra,
  };
}

test("policy exports the six watch statuses and known PR states", () => {
  assert.deepEqual(WATCH_STATUSES, ["QUEUE", "ADVANCE", "WAITING", "BLOCKER", "COMPLETE", "TIMEOUT"]);
  assert.deepEqual(PR_STATES, ["OPEN", "MERGED", "CLOSED"]);
});

test("evaluateStackWatch emits QUEUE for a ready verified lowest PR", () => {
  const result = evaluateStackWatch({ stack: [pr("tkt_1", 1)] });
  assert.equal(result.status, "QUEUE");
  assert.equal(result.reason, "ready-to-queue");
  assert.equal(result.targetTicketId, "tkt_1");
  assert.equal(result.targetPrNumber, 1);
  assert.ok(result.details);
});

test("evaluateStackWatch emits ADVANCE after the bottom PR is genuinely merged", () => {
  const result = evaluateStackWatch({
    stack: [
      pr("tkt_1", 1, { state: "MERGED", mergedAt: MERGED_AT }),
      pr("tkt_2", 2),
    ],
  });
  assert.equal(result.status, "ADVANCE");
  assert.equal(result.targetTicketId, "tkt_2");
  assert.equal(result.targetPrNumber, 2);
  assert.equal(result.details.lowerMerged, true);
});

test("evaluateStackWatch emits WAITING for pending checks or an active merge queue", () => {
  const pending = evaluateStackWatch({ stack: [pr("tkt_1", 1, { checks: { passed: 1, failed: 0, pending: 2 } })] });
  assert.equal(pending.status, "WAITING");
  assert.equal(pending.reason, "checks-pending");
  const queued = evaluateStackWatch({ stack: [pr("tkt_1", 1, { mergeQueueActive: true })] });
  assert.equal(queued.status, "WAITING");
  assert.equal(queued.reason, "merge-queue-active");
});

test("evaluateStackWatch emits BLOCKER for failed checks, stale or failed verdicts, conflicts, cycles, missing base and invalid state", () => {
  const failedCheck = evaluateStackWatch({ stack: [pr("tkt_1", 1, { checks: { passed: 1, failed: 1, pending: 0 } })] });
  assert.equal(failedCheck.status, "BLOCKER");
  assert.equal(failedCheck.reason, "failed-check");

  const stale = evaluateStackWatch({ stack: [pr("tkt_1", 1, { stale: true, staleReason: "patch-id-changed" })] });
  assert.equal(stale.status, "BLOCKER");
  assert.match(stale.reason, /stale-verdict/);

  const failedVerdict = evaluateStackWatch({ stack: [pr("tkt_1", 1, { verdict: "FAIL" })] });
  assert.equal(failedVerdict.status, "BLOCKER");
  assert.equal(failedVerdict.reason, "failed-verdict");

  const conflict = evaluateStackWatch({ stack: [pr("tkt_1", 1, { conflict: true })] });
  assert.equal(conflict.status, "BLOCKER");
  assert.equal(conflict.reason, "merge-conflict");

  const cycle = evaluateStackWatch({ stack: [pr("tkt_1", 1)], cycle: true });
  assert.equal(cycle.status, "BLOCKER");
  assert.equal(cycle.reason, "cycle");

  const missingBase = evaluateStackWatch({ stack: [pr("tkt_1", 1, { missingBase: true })] });
  assert.equal(missingBase.status, "BLOCKER");
  assert.equal(missingBase.reason, "missing-base");

  const closed = evaluateStackWatch({ stack: [pr("tkt_1", 1, { state: "CLOSED" })] });
  assert.equal(closed.status, "BLOCKER");
  assert.equal(closed.reason, "invalid-pr-state:closed-unmerged");

  const mergedWithoutDate = evaluateStackWatch({ stack: [pr("tkt_1", 1, { state: "MERGED", mergedAt: null })] });
  assert.equal(mergedWithoutDate.status, "BLOCKER");
  assert.equal(mergedWithoutDate.reason, "invalid-pr-state:merged-without-mergedAt");

  const missingVerdict = evaluateStackWatch({ stack: [pr("tkt_1", 1, { verdict: null })] });
  assert.equal(missingVerdict.status, "BLOCKER");
  assert.equal(missingVerdict.reason, "missing-verdict");
});

test("evaluateStackWatch emits COMPLETE only when every PR is genuinely merged", () => {
  const result = evaluateStackWatch({
    stack: [
      pr("tkt_1", 1, { state: "MERGED", mergedAt: MERGED_AT }),
      pr("tkt_2", 2, { state: "MERGED", mergedAt: MERGED_AT }),
    ],
  });
  assert.equal(result.status, "COMPLETE");
  assert.equal(result.reason, "all-prs-merged");
  assert.equal(result.details.mergedCount, 2);
});

test("evaluateStackWatch emits TIMEOUT when elapsed time exceeds the timeout", () => {
  const result = evaluateStackWatch({ stack: [pr("tkt_1", 1)] }, { now: 2000, startedAt: 1, timeoutMs: 1000 });
  assert.equal(result.status, "TIMEOUT");
  assert.equal(result.reason, "watch-timeout");
  assert.equal(result.details.elapsedMs, 1999);
  const notYet = evaluateStackWatch({ stack: [pr("tkt_1", 1)] }, { elapsedMs: 500, timeoutMs: 1000 });
  assert.equal(notYet.status, "QUEUE");
});

test("evaluateStackWatch throws an explicit error on unknown state", () => {
  assert.throws(() => evaluateStackWatch({ stack: [pr("tkt_1", 1, { state: "MYSTERY" })] }), /Unknown PR state: MYSTERY/);
  assert.throws(() => evaluateStackWatch("bogus"), /Unknown stack watch state/);
  assert.throws(() => evaluateStackWatch({ entries: [null] }), /Unknown PR state/);
});
