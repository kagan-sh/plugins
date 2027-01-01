// @ts-check

const PASSED_STATES = new Set(["SUCCESS"]);
const SKIPPED_STATES = new Set(["NEUTRAL", "SKIPPED"]);
const FAILED_STATES = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR", "STALE"]);

/** @typedef {"passed" | "pending" | "failed" | "skipped"} CheckState */
/** @typedef {{ name: string, state: CheckState }} CheckItem */
/** @typedef {{ total: number, passed: number, pending: number, failed: number, skipped: number, items: CheckItem[] }} CheckRollup */
/** @typedef {{ total: number, passed: number, pending: number, failed: number, skipped: number, pendingNames: string[], failedNames: string[] }} CompactCheckRollup */

/** Counts for a GitHub statusCheckRollup: passed, failed and still running. */
export function checkCounts(rollup) {
  const counts = { passed: 0, failed: 0, pending: 0 };
  for (const check of rollup ?? []) {
    const state = String(check.conclusion ?? check.state ?? "").toUpperCase();
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(state)) counts.passed += 1;
    else if (["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"].includes(state)) counts.failed += 1;
    else counts.pending += 1;
  }
  return counts;
}

/**
 * Normalize a GitHub statusCheckRollup into counts plus per-check items.
 * @param {readonly any[] | null | undefined} rollup
 * @returns {CheckRollup}
 */
export function checkRollup(rollup) {
  /** @type {CheckRollup} */
  const summary = { total: 0, passed: 0, pending: 0, failed: 0, skipped: 0, items: [] };
  for (const check of rollup ?? []) {
    if (!check || typeof check !== "object") continue;
    const raw = String(check.conclusion || check.state || check.status || "").toUpperCase();
    /** @type {CheckState} */
    let state = "pending";
    if (PASSED_STATES.has(raw)) state = "passed";
    else if (SKIPPED_STATES.has(raw)) state = "skipped";
    else if (FAILED_STATES.has(raw)) state = "failed";
    const name = String(check.name ?? check.context ?? check.workflowName ?? "Check").trim() || "Check";
    summary.total += 1;
    summary[state] += 1;
    summary.items.push({ name, state });
  }
  return summary;
}

/**
 * Compact check summary for board cards, keeping pending and failed check names for tooltips.
 * @param {CheckRollup | null | undefined} rollup
 * @returns {CompactCheckRollup}
 */
export function compactCheckRollup(rollup) {
  if (!rollup) return { total: 0, passed: 0, pending: 0, failed: 0, skipped: 0, pendingNames: [], failedNames: [] };
  const pendingNames = [];
  const failedNames = [];
  for (const item of rollup.items ?? []) {
    if (item.state === "failed" && failedNames.length < 20) failedNames.push(item.name);
    else if (item.state === "pending" && pendingNames.length < 20) pendingNames.push(item.name);
  }
  return {
    total: rollup.total,
    passed: rollup.passed,
    pending: rollup.pending,
    failed: rollup.failed,
    skipped: rollup.skipped,
    pendingNames,
    failedNames,
  };
}


