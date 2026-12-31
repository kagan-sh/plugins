// @ts-check
// Pure, side-effect-free state machine for deterministic stacked-PR watching.
// No timers, sleeps, process calls or model calls live here.

export const WATCH_STATUSES = ["QUEUE", "ADVANCE", "WAITING", "BLOCKER", "COMPLETE", "TIMEOUT"];
export const PR_STATES = ["OPEN", "MERGED", "CLOSED"];
const PASSING_VERDICTS = new Set(["PASS", "PASS+NOTES"]);

function stackEntries(state) {
  if (Array.isArray(state)) return state;
  if (!state || typeof state !== "object") throw new Error("Unknown stack watch state");
  if (Array.isArray(state.stack)) return state.stack;
  if (Array.isArray(state.entries)) return state.entries;
  if (Array.isArray(state.prs)) return state.prs;
  return null;
}

function normalizedState(entry) {
  if (entry.state == null || entry.state === "") return null;
  const value = String(entry.state).toUpperCase();
  if (!PR_STATES.includes(value)) throw new Error(`Unknown PR state: ${entry.state}`);
  return value;
}

function isMerged(entry, prState) {
  if (prState === "MERGED") return Boolean(entry.mergedAt);
  if (prState === "OPEN" || prState === "CLOSED") return false;
  // A compact state without an explicit PR state may still carry merged + mergedAt.
  if (entry.merged !== true) return false;
  return entry.mergedAt === undefined || Boolean(entry.mergedAt);
}

function mergeWithoutTimestamp(entry, prState) {
  return prState === "MERGED" && !entry.mergedAt;
}

function checkCounts(entry) {
  const checks = entry.checks && typeof entry.checks === "object" ? entry.checks : null;
  if (checks) {
    return {
      passed: Number(checks.passed ?? 0) || 0,
      failed: Number(checks.failed ?? 0) || 0,
      pending: Number(checks.pending ?? 0) || 0,
    };
  }
  const rollup = Array.isArray(entry.statusCheckRollup) ? entry.statusCheckRollup : null;
  if (!rollup) return { passed: 0, failed: 0, pending: 0 };
  let passed = 0;
  let failed = 0;
  let pending = 0;
  for (const item of rollup) {
    const conclusion = item?.conclusion == null ? "" : String(item.conclusion).toUpperCase();
    const status = item?.status == null ? "" : String(item.status).toUpperCase();
    if (conclusion && !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion)) failed += 1;
    else if (status === "COMPLETED" || conclusion) passed += 1;
    else pending += 1;
  }
  return { passed, failed, pending };
}

function verdictState(entry) {
  const rawVerdict = entry.verdict == null ? null : String(entry.verdict).trim().toUpperCase();
  const verdict = rawVerdict === "PASS_NOTES" || rawVerdict === "PASS-NOTES" ? "PASS+NOTES" : rawVerdict;
  const patchChanged = entry.patchId != null && entry.verdictPatchId != null && String(entry.patchId) !== String(entry.verdictPatchId);
  const stale = Boolean(entry.stale) || Boolean(entry.freshness?.stale) || patchChanged;
  const reason = entry.staleReason ?? entry.freshness?.reason ?? (patchChanged ? "patch-id-changed" : null);
  const passing = PASSING_VERDICTS.has(verdict ?? "");
  const valid = entry.validVerdict !== undefined
    ? Boolean(entry.validVerdict) && !stale
    : passing && !stale;
  return { verdict, passing, stale, reason, valid, failure: verdict === "FAIL" };
}

function isConflict(entry) {
  if (entry.conflict === true || entry.conflicts === true) return true;
  if (String(entry.mergeable ?? "").toUpperCase() === "CONFLICTING") return true;
  return String(entry.mergeStateStatus ?? "").toUpperCase() === "DIRTY";
}

function missingBase(entry) {
  if (entry.missingBase === true) return true;
  return entry.baseBranch === "";
}

function isQueueActive(entry, top) {
  return Boolean(
    entry.mergeQueueActive
    ?? entry.inMergeQueue
    ?? entry.queued
    ?? top?.mergeQueueActive,
  );
}

function entryTarget(entry) {
  if (!entry) return { targetTicketId: null, targetPrNumber: null };
  return {
    targetTicketId: entry.ticketId ?? null,
    targetPrNumber: entry.prNumber ?? entry.pr ?? (Number.isInteger(entry.number) ? entry.number : null),
  };
}

function outcome(status, reason, entry, details = {}) {
  return {
    status,
    reason,
    ...entryTarget(entry),
    details,
  };
}

/**
 * Deterministically evaluate one stack snapshot.
 * @param {any} state
 * @param {{ now?: number, startedAt?: number, elapsedMs?: number, timeoutMs?: number }} [opts]
 */
export function evaluateStackWatch(state, opts = {}) {
  const entries = stackEntries(state);
  if (!entries) throw new Error("Unknown stack watch state");
  const top = Array.isArray(state) ? null : state;
  const timeoutMs = opts.timeoutMs ?? top?.timeoutMs ?? null;
  let elapsedMs = opts.elapsedMs ?? top?.elapsedMs ?? null;
  if (elapsedMs == null && timeoutMs != null) {
    const now = opts.now ?? top?.now;
    const startedAt = opts.startedAt ?? top?.startedAt;
    if (now != null && startedAt != null) elapsedMs = Number(now) - Number(startedAt);
  }
  const detailsBase = { stackSize: entries.length, elapsedMs, timeoutMs };

  if (!entries.length) return outcome("BLOCKER", "empty-stack", null, detailsBase);
  if (top?.cycle || entries.some(entry => entry?.cycle === true)) {
    return outcome("BLOCKER", "cycle", entries.find(entry => entry?.cycle === true) ?? entries[0], detailsBase);
  }

  const prStates = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") throw new Error("Unknown PR state: missing entry");
    prStates.push(normalizedState(entry));
  }
  const merged = entries.map((entry, index) => isMerged(entry, prStates[index]));
  const frontierIndex = merged.findIndex(value => !value);

  // A MERGED state without mergedAt is not a real merge; report it explicitly.
  for (let index = 0; index < entries.length; index++) {
    if (mergeWithoutTimestamp(entries[index], prStates[index])) {
      return outcome("BLOCKER", "invalid-pr-state:merged-without-mergedAt", entries[index], { ...detailsBase, index });
    }
  }

  if (frontierIndex < 0) {
    return outcome("COMPLETE", "all-prs-merged", entries.at(-1) ?? null, {
      ...detailsBase,
      mergedCount: entries.length,
    });
  }

  const timedOut = timeoutMs != null && Number.isFinite(Number(timeoutMs)) && elapsedMs != null
    && (Number(elapsedMs) > Number(timeoutMs) || (Number(timeoutMs) <= 0 && Number(elapsedMs) >= 0));
  if (timedOut) {
    return outcome("TIMEOUT", "watch-timeout", entries[frontierIndex], {
      ...detailsBase,
      index: frontierIndex,
      merge: merged.map((value, index) => ({ ticketId: entries[index]?.ticketId ?? null, merged: value })),
    });
  }

  const frontier = entries[frontierIndex];
  const frontierState = prStates[frontierIndex];
  const checks = checkCounts(frontier);
  const verdict = verdictState(frontier);
  const lowerMerged = frontierIndex > 0;
  const details = {
    ...detailsBase,
    index: frontierIndex,
    lowerMerged,
    checks,
    verdict: {
      value: verdict.verdict,
      valid: verdict.valid,
      stale: verdict.stale,
      reason: verdict.reason,
    },
  };

  if (frontier.prError) return outcome("BLOCKER", "pr-lookup-error", frontier, details);
  if (frontier.prNumber == null) return outcome("BLOCKER", "missing-pr", frontier, details);
  if (frontierState === "CLOSED") {
    return outcome("BLOCKER", "invalid-pr-state:closed-unmerged", frontier, details);
  }
  if (isConflict(frontier)) return outcome("BLOCKER", "merge-conflict", frontier, details);
  if (missingBase(frontier)) return outcome("BLOCKER", "missing-base", frontier, details);
  if (checks.failed > 0) return outcome("BLOCKER", "failed-check", frontier, details);
  if (verdict.failure) return outcome("BLOCKER", "failed-verdict", frontier, details);
  if (verdict.stale) return outcome("BLOCKER", verdict.reason ? `stale-verdict:${verdict.reason}` : "stale-verdict", frontier, details);
  if (!verdict.valid && !lowerMerged) return outcome("BLOCKER", "missing-verdict", frontier, details);

  if (isQueueActive(frontier, top)) {
    return outcome("WAITING", "merge-queue-active", frontier, details);
  }
  if (checks.pending > 0) {
    return outcome("WAITING", "checks-pending", frontier, details);
  }

  if (lowerMerged) {
    return outcome("ADVANCE", "lower-pr-merged", frontier, details);
  }
  if (verdict.valid) {
    return outcome("QUEUE", "ready-to-queue", frontier, details);
  }
  // Every outcome above is explicit; this guards against an unexpected future shape.
  return outcome("BLOCKER", "not-ready", frontier, details);
}
