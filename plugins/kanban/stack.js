// @ts-check
// Stacked pull request tracking, patch-id verdicts, verified ceilings and deterministic watch wake-up.
import { query, run } from "kagan/database";
import { run as exec } from "kagan/process";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import * as mode from "./mode.js";
import * as effects from "./effects.js";
import { ticketGitDir, runGit } from "./worktree.js";
import { evaluateStackWatch } from "./policy.js";

export const PR_VERDICTS = ["PASS", "PASS+NOTES", "FAIL"];
export const WAKE_STATUSES = ["ADVANCE", "BLOCKER", "COMPLETE"];
const PASSING = new Set(["PASS", "PASS+NOTES"]);

/** Validate a pull request number as a positive integer. */
export function parsePrNumber(value) {
  const raw = typeof value === "number" ? value : Number(String(value ?? "").trim());
  if (!Number.isSafeInteger(raw) || raw < 1 || !/^\d+$/.test(String(value ?? "").trim())) {
    throw new Error("Pull request number must be a positive whole number");
  }
  return raw;
}

export function normalizeVerdict(value) {
  const raw = String(value ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (raw === "pass" || raw === "approved" || raw === "approve") return "PASS";
  if (raw === "pass-notes" || raw === "pass+notes" || raw === "pass-with-notes") return "PASS+NOTES";
  if (raw === "fail" || raw === "failed" || raw === "reject" || raw === "rejected") return "FAIL";
  throw new Error("Verdict must be pass, pass-notes, or fail");
}

/** The explicit stack parent, or one unambiguous same-parent blocker; otherwise null. */
export async function resolveStackParent(ticket) {
  if (ticket.stackParentTicketId) return String(ticket.stackParentTicketId);
  const rows = await query(
    `SELECT t.id AS id FROM ticket_block b JOIN ticket t ON t.id = b.blocker_id
     WHERE b.blocked_id = ? AND t.parent_id IS ? ORDER BY t.number`,
    [ticket.id, ticket.parentId ?? null],
  );
  if (rows.length !== 1) return null;
  const id = String(rows[0].id);
  return id === String(ticket.id) ? null : id;
}

/** Stack order from the bottom root to the given ticket; rejects cycles clearly. */
export async function stackChain(ticketId) {
  const chain = [];
  const seen = new Set();
  let current = String(ticketId);
  while (current) {
    if (seen.has(current)) {
      throw new Error(`Stack cycle detected: ${[...chain, current].join(" -> ")}`);
    }
    seen.add(current);
    const ticket = await store.ticketRow(current);
    chain.push(current);
    const parent = await resolveStackParent(ticket);
    if (parent === current) throw new Error(`Stack cycle detected: ${current} is its own stack parent`);
    current = parent;
  }
  return chain.reverse();
}

export async function stackAncestors(ticketId) {
  const chain = await stackChain(ticketId);
  return chain.slice(0, -1);
}

/** Bottom-up stack groups for a project, detecting cycles across all tickets. */
export async function stackGroups(projectId) {
  const rows = await query("SELECT * FROM ticket WHERE project_id = ? ORDER BY number", [projectId]);
  const tickets = rows.map(store.ticket);
  const byId = new Map(tickets.map(ticket => [ticket.id, ticket]));
  const parentOf = new Map();
  for (const ticket of tickets) parentOf.set(ticket.id, await resolveStackParent(ticket));
  const children = new Map();
  for (const ticket of tickets) {
    const parentId = parentOf.get(ticket.id);
    if (!parentId) continue;
    if (!byId.has(parentId)) throw new Error(`Stack parent ${parentId} of #${ticket.number} is not in this project`);
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(ticket.id);
  }
  const visited = new Set();
  const groups = [];
  for (const ticket of tickets) {
    if (parentOf.get(ticket.id)) continue;
    const group = [];
    const stack = [ticket.id];
    while (stack.length) {
      const id = stack.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      group.push(id);
      const kids = (children.get(id) ?? []).slice().reverse();
      for (const kid of kids) stack.push(kid);
    }
    groups.push(group);
  }
  if (visited.size !== tickets.length) {
    const stuck = tickets.find(ticket => !visited.has(ticket.id));
    await stackChain(stuck.id);
    throw new Error(`Stack cycle detected at #${stuck.number}`);
  }
  return groups;
}

export function linkStack(ticketId, input = {}) {
  return store.serial(() => linkStackInner(ticketId, input));
}

async function linkStackInner(ticketId, input = {}) {
  const ticket = await store.ticketRow(ticketId);
  const rawPr = input.prNumber ?? input.pr;
  let prNumber = ticket.prNumber;
  if (rawPr !== undefined && rawPr !== null && rawPr !== "") prNumber = parsePrNumber(rawPr);
  if (prNumber === null || prNumber === undefined) throw new Error("Give --pr <number> to link a pull request");
  let parentId = ticket.stackParentTicketId ?? null;
  if (input.parentTicketId !== undefined) {
    const rawParent = input.parentTicketId;
    if (rawParent === null || rawParent === "" || rawParent === "none") parentId = null;
    else {
      const parent = await store.ticketRow(String(rawParent));
      if (parent.id === ticket.id) throw new Error("A ticket cannot be its own stack parent");
      if (parent.projectId !== ticket.projectId) throw new Error("A stack parent must be in the same project as the ticket");
      const parentChain = await stackChain(parent.id);
      if (parentChain.includes(ticket.id)) {
        throw new Error(`Stack cycle detected: #${parent.number} cannot be the stack parent of #${ticket.number}`);
      }
      parentId = parent.id;
    }
  }
  let baseBranch = ticket.stackBaseBranch;
  if (input.baseBranch !== undefined || input.base !== undefined) {
    const rawBase = input.baseBranch !== undefined ? input.baseBranch : input.base;
    baseBranch = rawBase === null || rawBase === "" || rawBase === "none" ? null : String(rawBase);
  }
  await run(
    "UPDATE ticket SET pr_number = ?, stack_parent_ticket_id = ?, stack_base_branch = ?, updated_at = ? WHERE id = ?",
    [prNumber, parentId, baseBranch, Date.now(), ticket.id],
  );
  store.touch();
  return store.ticketRow(ticket.id);
}

/** Compute a stable patch-id with two kagan/process calls and no shell. @param {{cwd?: string, base?: string, head?: string}} [options] */
export async function computePatchId(options = {}) {
  const { cwd, base, head } = options;
  const baseRef = String(base ?? "").trim();
  const headRef = String(head ?? "").trim();
  if (!baseRef) throw new Error("A base revision is required to compute patch-id");
  if (!headRef) throw new Error("A head revision is required to compute patch-id");
  if (baseRef.startsWith("-")) throw new Error("A base revision cannot start with a dash");
  if (headRef.startsWith("-")) throw new Error("A head revision cannot start with a dash");
  let diff;
  try {
    diff = await exec("git", ["diff", `${baseRef}...${headRef}`], { cwd });
  } catch (error) {
    throw new Error(`git diff failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (Number(diff?.exitCode) !== 0) {
    const detail = String(diff?.stderr ?? diff?.stdout ?? "").trim();
    throw new Error(`git diff ${baseRef}...${headRef} failed${detail ? `: ${detail}` : ""}`);
  }
  const output = String(diff?.stdout ?? "");
  if (!output.trim()) throw new Error(`Empty diff between ${baseRef} and ${headRef}; cannot compute patch-id`);
  let result;
  try {
    result = await exec("git", ["patch-id", "--stable"], { cwd, stdin: output });
  } catch (error) {
    throw new Error(`git patch-id --stable failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (Number(result?.exitCode) !== 0) {
    const detail = String(result?.stderr ?? result?.stdout ?? "").trim();
    throw new Error(`git patch-id --stable failed${detail ? `: ${detail}` : ""}`);
  }
  const token = String(result?.stdout ?? "").trim().split(/\s+/)[0] ?? "";
  if (!/^[0-9a-f]+$/i.test(token)) throw new Error(`git patch-id --stable returned no patch id for ${baseRef}...${headRef}`);
  return token;
}

export function isReallyMerged(pull) {
  if (!pull || typeof pull !== "object") return false;
  return String(pull.state ?? "").toUpperCase() === "MERGED" && Boolean(pull.mergedAt);
}

/** Read merge facts through gh; queue acceptance alone is never treated as merged. */
export async function fetchPullRequest(prNumber, options = {}) {
  const number = parsePrNumber(prNumber);
  const args = ["pr", "view", String(number), "--json", "state,mergedAt,baseRefName"];
  const result = await exec("gh", args, options.cwd ? { cwd: options.cwd, timeoutMs: 30000 } : { timeoutMs: 30000 });
  if (Number(result?.exitCode) !== 0) {
    const detail = String(result?.stderr ?? result?.stdout ?? "").trim();
    throw new Error(`gh pr view ${number} failed${detail ? `: ${detail}` : ""}`);
  }
  let parsed;
  try { parsed = JSON.parse(String(result?.stdout ?? "{}")); }
  catch { throw new Error(`gh pr view ${number} did not return JSON`); }
  const state = parsed.state == null ? null : String(parsed.state).toUpperCase();
  return {
    number,
    state,
    mergedAt: parsed.mergedAt ?? null,
    baseRefName: parsed.baseRefName == null ? null : String(parsed.baseRefName),
    merged: isReallyMerged({ state, mergedAt: parsed.mergedAt }),
    statusCheckRollup: Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : null,
    mergeQueueEntry: parsed.mergeQueueEntry ?? null,
  };
}

export function verdictRecord(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    ticketId: String(row.ticket_id),
    projectId: String(row.project_id),
    prNumber: row.pr_number == null ? null : Number(row.pr_number),
    baseBranch: row.base_branch == null ? null : String(row.base_branch),
    headSha: String(row.head_sha),
    patchId: String(row.patch_id),
    verdict: String(row.verdict),
    verifierThreadId: row.verifier_thread_id == null ? null : String(row.verifier_thread_id),
    verifierRole: row.verifier_role == null ? null : String(row.verifier_role),
    notes: row.notes == null ? null : String(row.notes),
    verifiedAt: Number(row.verified_at),
  };
}

export async function latestPrVerdict(ticketId) {
  const rows = await query("SELECT * FROM pr_verdict WHERE ticket_id = ? ORDER BY id DESC LIMIT 1", [ticketId]);
  return verdictRecord(rows[0]);
}

/** Compare the latest verdict with the current revision; a matching patch-id survives a restack. */
export function evaluateVerdictFreshness(latest, current = {}) {
  if (!latest) {
    return {
      verdict: null, preserved: false, stale: false, staleReason: null, reason: "no-verdict",
      valid: false, fresh: false, headSha: current.headSha ?? null, patchId: current.patchId ?? null,
      verdictHeadSha: null, verdictPatchId: null,
    };
  }
  const latestHead = latest.headSha ?? latest.head_sha ?? null;
  const latestPatch = latest.patchId ?? latest.patch_id ?? null;
  const verdict = String(latest.verdict ?? "").toUpperCase();
  const currentHead = current.headSha ?? null;
  const currentPatch = current.patchId ?? null;
  const sameHead = Boolean(currentHead && latestHead && String(currentHead) === String(latestHead));
  const samePatch = Boolean(currentPatch && latestPatch && String(currentPatch) === String(latestPatch));
  const preserved = currentPatch && latestPatch ? samePatch : sameHead;
  const stale = !preserved;
  const staleReason = stale ? "patch-id-changed" : null;
  return {
    verdict,
    preserved,
    stale,
    staleReason,
    reason: staleReason,
    valid: PASSING.has(verdict) && !stale,
    fresh: !stale,
    headSha: currentHead,
    patchId: currentPatch,
    verdictHeadSha: latestHead,
    verdictPatchId: latestPatch,
  };
}

export async function prVerdictFreshness(ticketId, current = {}) {
  return evaluateVerdictFreshness(await latestPrVerdict(ticketId), current);
}

async function isAuthorThread(ticket, threadId, role) {
  if (role === "writer") return true;
  if (role === "reviewer" || role === "supervisor") return false;
  const thread = await store.readThread(threadId).catch(() => null);
  const tagged = thread?.metadata?.role ?? thread?.role ?? null;
  if (tagged === "writer") return true;
  if (tagged === "reviewer") return false;
  const links = await query("SELECT role FROM ticket_thread WHERE ticket_id = ? AND thread_id = ?", [ticket.id, threadId]);
  if (links.length) {
    const linkRole = links[0].role == null ? "writer" : String(links[0].role);
    return linkRole === "writer";
  }
  return false;
}

async function headShaFor(cwd, headRef) {
  if (!cwd) throw new Error("No worktree or project directory is available to resolve the head revision");
  const result = await runGit(cwd, ["rev-parse", headRef]);
  if (result.exitCode !== 0) {
    const detail = String(result.stderr ?? result.stdout ?? "").trim();
    throw new Error(`Could not resolve head revision ${headRef}${detail ? `: ${detail}` : ""}`);
  }
  const sha = String(result.stdout).trim().split(/\s+/)[0] ?? "";
  if (!sha) throw new Error(`Could not resolve head revision ${headRef}`);
  return sha;
}

export function recordPrVerdict(ticketId, input = {}) {
  return store.serial(() => recordPrVerdictInner(ticketId, input));
}

async function recordPrVerdictInner(ticketId, input = {}) {
  const ticket = await store.ticketRow(ticketId);
  const verdict = normalizeVerdict(input.verdict);
  const threadId = input.threadId ?? input.verifierThreadId ?? input.actorThreadId ?? null;
  const verifierRole = threadId ? await store.threadRole(threadId).catch(() => null) : null;
  if (PASSING.has(verdict) && !input.human && threadId) {
    if (await isAuthorThread(ticket, String(threadId), verifierRole)) {
      throw new Error("Self-approval refused: the author thread cannot record PASS or PASS+NOTES; use an independent reviewer or a person");
    }
  }
  let prNumber = ticket.prNumber ?? null;
  if (input.prNumber !== undefined && input.prNumber !== null && input.prNumber !== "") prNumber = parsePrNumber(input.prNumber);
  const baseBranchRaw = input.baseBranch ?? input.base ?? ticket.stackBaseBranch ?? "origin/main";
  const baseBranch = String(baseBranchRaw);
  const baseRef = input.base !== undefined ? String(input.base) : String(input.baseBranch ?? ticket.stackBaseBranch ?? "origin/main");
  const headRef = input.head !== undefined ? String(input.head) : String(input.headSha ?? "HEAD");
  const cwdInput = input.cwd;
  const cwd = cwdInput ?? (await ticketGitDir(ticket)).path;
  let headSha;
  if (input.headSha !== undefined && input.headSha !== null) headSha = String(input.headSha);
  else if (input.head !== undefined && /^[0-9a-f]{7,40}$/i.test(String(input.head).trim())) headSha = String(input.head).trim();
  else headSha = await headShaFor(cwd, headRef);
  const patchId = input.patchId !== undefined && input.patchId !== null
    ? String(input.patchId)
    : await computePatchId({ cwd, base: baseRef, head: headRef });
  const notes = input.notes ?? input.note ?? null;
  const now = input.verifiedAt ?? Date.now();
  const { lastId } = await run(
    `INSERT INTO pr_verdict (ticket_id, project_id, pr_number, base_branch, head_sha, patch_id, verdict, verifier_thread_id, verifier_role, notes, verified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [ticket.id, ticket.projectId, prNumber, baseBranch, headSha, patchId, verdict, threadId == null ? null : String(threadId), verifierRole, notes == null ? null : String(notes), now],
  );
  const rows = await query("SELECT * FROM pr_verdict WHERE id = ?", [lastId]);
  const record = verdictRecord(rows[0]);
  store.touch();
  const freshness = evaluateVerdictFreshness(record, { headSha, patchId });
  return { ...record, preserved: freshness.preserved, stale: freshness.stale, staleReason: freshness.staleReason };
}

async function gitHeadSha(cwd) {
  if (!cwd) return null;
  const result = await runGit(cwd, ["rev-parse", "HEAD"]);
  if (result.exitCode !== 0) return null;
  return String(result.stdout).trim().split(/\s+/)[0] || null;
}

async function buildStackEntry(ticket, options = {}) {
  const cwd = options.cwd ?? (await ticketGitDir(ticket)).path;
  const entry = {
    ticketId: ticket.id,
    ticketNumber: ticket.number,
    title: ticket.title,
    stage: ticket.stage,
    prNumber: ticket.prNumber == null ? null : Number(ticket.prNumber),
    baseBranch: ticket.stackBaseBranch ?? null,
    headSha: null,
    patchId: null,
    state: null,
    merged: false,
    mergedAt: null,
    checks: null,
    mergeQueueActive: false,
    verdict: null,
    verdictId: null,
    verdictHeadSha: null,
    verdictPatchId: null,
    verdictNotes: null,
    verifiedAt: null,
    preserved: false,
    stale: false,
    staleReason: null,
    fresh: false,
    validVerdict: false,
    prError: null,
    patchError: null,
    missingBase: false,
  };
  let pull = null;
  if (entry.prNumber != null) {
    try {
      pull = options.pullFor ? await options.pullFor(entry.prNumber, ticket) : await fetchPullRequest(entry.prNumber, { cwd });
      entry.state = pull.state ?? null;
      entry.mergedAt = pull.mergedAt ?? null;
      entry.merged = isReallyMerged(pull);
      if (!entry.baseBranch && pull.baseRefName) entry.baseBranch = String(pull.baseRefName);
      entry.mergeQueueActive = Boolean(pull.mergeQueueEntry || pull.mergeQueueActive || pull.inMergeQueue);
      if (pull.statusCheckRollup) entry.checks = pull.statusCheckRollup;
    } catch (error) {
      entry.prError = error instanceof Error ? error.message : String(error);
      entry.merged = false;
    }
  }
  if (!entry.baseBranch || !String(entry.baseBranch).trim()) {
    entry.missingBase = true;
    entry.baseBranch = entry.baseBranch ?? null;
  }
  if (options.headSha !== undefined) entry.headSha = options.headSha;
  else entry.headSha = await gitHeadSha(cwd);
  if (options.patchId !== undefined) entry.patchId = options.patchId;
  else if (cwd && entry.baseBranch) {
    const headRef = options.headRef ?? entry.headSha ?? "HEAD";
    const baseRef = options.baseRef ?? entry.baseBranch;
    try {
      entry.patchId = await computePatchId({ cwd, base: baseRef, head: headRef });
    } catch (error) {
      entry.patchError = error instanceof Error ? error.message : String(error);
    }
  }
  const latest = await latestPrVerdict(ticket.id);
  const freshness = evaluateVerdictFreshness(latest, { headSha: entry.headSha, patchId: entry.patchId });
  entry.verdict = freshness.verdict;
  entry.verdictId = latest?.id ?? null;
  entry.verdictHeadSha = latest?.headSha ?? null;
  entry.verdictPatchId = latest?.patchId ?? null;
  entry.verdictNotes = latest?.notes ?? null;
  entry.verifiedAt = latest?.verifiedAt ?? null;
  entry.preserved = freshness.preserved;
  entry.stale = freshness.stale;
  entry.staleReason = freshness.staleReason;
  entry.fresh = freshness.fresh;
  entry.validVerdict = freshness.valid;
  entry.freshness = freshness;
  return entry;
}

/** Bottom-up status for every stack in a project, with contiguous verifiedRun and ceiling. */
export async function stackStatus(projectId, options = {}) {
  const groups = await stackGroups(projectId);
  const stacks = [];
  for (const group of groups) {
    const tickets = await Promise.all(group.map(id => store.ticketRow(id)));
    const hasPr = tickets.some(ticket => ticket.prNumber != null);
    const hasLink = tickets.some(ticket => ticket.stackParentTicketId != null);
    if (!hasPr && !hasLink) continue;
    const entries = [];
    for (const ticket of tickets) entries.push(await buildStackEntry(ticket, {
      pullFor: options.pullFor,
      headSha: options.headShaFor ? await options.headShaFor(ticket) : undefined,
      patchId: options.patchIdFor ? await options.patchIdFor(ticket) : undefined,
      cwd: options.cwdFor ? await options.cwdFor(ticket) : undefined,
    }));
    const verifiedRun = [];
    let ceiling = null;
    let blockedAt = null;
    for (const entry of entries) {
      const cleared = entry.merged || entry.validVerdict;
      if (!cleared) { blockedAt = entry.ticketId; break; }
      verifiedRun.push(entry.ticketId);
      ceiling = entry.ticketId;
    }
    const ceilingEntry = ceiling ? entries.find(entry => entry.ticketId === ceiling) : null;
    const complete = entries.length > 0 && entries.every(entry => entry.merged);
    stacks.push({
      projectId,
      rootTicketId: entries[0]?.ticketId ?? null,
      stackParentTicketId: null,
      ticketIds: entries.map(entry => entry.ticketId),
      prs: entries,
      entries,
      verifiedRun,
      verifiedRunCount: verifiedRun.length,
      ceiling,
      ceilingTicketId: ceiling,
      ceilingNumber: ceilingEntry?.ticketNumber ?? null,
      ceilingPrNumber: ceilingEntry?.prNumber ?? null,
      blockedAt,
      complete,
    });
  }
  return { projectId, stacks };
}

/** Non-null refusal when a stacked ticket sits above an unmerged or unverified lower PR. */
export async function stackCeilingProblem(ticket, options = {}) {
  const chain = await stackChain(ticket.id);
  const chainTickets = await Promise.all(chain.map(id => store.ticketRow(id)));
  const hasPr = chainTickets.some(item => item.prNumber != null);
  const hasLink = chainTickets.some(item => item.stackParentTicketId != null);
  if (!hasPr && !hasLink) return null;
  const lowerIds = chain.slice(0, -1);
  if (!lowerIds.length) return null;
  for (const lowerId of lowerIds) {
    const lower = await store.ticketRow(lowerId);
    if (lower.prNumber == null) {
      return `Cannot move #${ticket.number} to Done: lower stacked ticket #${lower.number} has no linked pull request`;
    }
    const entry = await buildStackEntry(lower, options);
    if (entry.prError) {
      return `Cannot move #${ticket.number} to Done: could not confirm lower stacked PR #${lower.prNumber} (#${lower.number}): ${entry.prError}`;
    }
    if (!entry.merged) {
      return `Cannot move #${ticket.number} to Done: lower stacked PR #${lower.prNumber} (#${lower.number}) is not merged yet`;
    }
    if (!entry.validVerdict) {
      const why = entry.stale ? entry.staleReason : entry.verdict ? `verdict is ${entry.verdict}` : "no current PASS verdict";
      return `Cannot move #${ticket.number} to Done: lower stacked PR #${lower.prNumber} (#${lower.number}) is unverified (${why})`;
    }
  }
  return null;
}

function combineWatchResults(results) {
  const rank = { BLOCKER: 6, ADVANCE: 5, QUEUE: 4, WAITING: 3, TIMEOUT: 2, COMPLETE: 1 };
  let best = null;
  for (const item of results) {
    if (!best || (rank[item.status] ?? 0) > (rank[best.status] ?? 0)) best = item;
  }
  return best;
}

/** Gather stack state and run the pure policy state machine over every stack. */
export async function collectStackWatchState(projectId, options = {}) {
  const snapshot = await stackStatus(projectId, options);
  const timeoutMs = options.timeoutMs ?? 30 * 60_000;
  const startedAt = options.startedAt ?? Date.now();
  const now = options.now ?? Date.now();
  const results = [];
  for (const stack of snapshot.stacks) {
    const result = evaluateStackWatch(stack, {
      timeoutMs, startedAt, now,
      elapsedMs: options.elapsedMs,
    });
    results.push({ ...result, details: { ...result.details, rootTicketId: stack.rootTicketId } });
  }
  if (!results.length) {
    return {
      status: "BLOCKER",
      reason: "no-stacks",
      targetTicketId: null,
      targetPrNumber: null,
      details: { stackSize: 0, stackCount: 0, startedAt, now, timeoutMs, rootTicketId: null },
      results: [],
      stacks: snapshot.stacks,
    };
  }
  const primary = combineWatchResults(results);
  return {
    ...primary,
    details: { ...primary.details, stackCount: results.length, startedAt, now, timeoutMs },
    results,
    stacks: snapshot.stacks,
  };
}

/**
 * Record a wake action idempotently and send it through threads.sendIfIdle.
 * Only ADVANCE, BLOCKER and COMPLETE wake; QUEUE, WAITING and TIMEOUT stay silent.
 */
export async function wakeOnStackEvaluation(projectId, evaluation, options = {}) {
  if (!WAKE_STATUSES.includes(evaluation.status)) {
    return {
      woke: false, skipped: true, reason: `status-${evaluation.status}`,
      effectId: null, modeEpoch: options.modeEpoch ?? null, threadId: null,
    };
  }
  const currentMode = await mode.getMode(projectId);
  const captured = options.modeEpoch ?? currentMode.modeEpoch;
  if (currentMode.mode === "manual") {
    return {
      woke: false, skipped: true, reason: "manual-mode",
      effectId: null, modeEpoch: captured, threadId: null,
    };
  }
  const supervisorId = currentMode.supervisorThreadId;
  if (!supervisorId) {
    return {
      woke: false, skipped: true, reason: "no-supervisor",
      effectId: null, modeEpoch: captured, threadId: null,
    };
  }
  const supervisor = await store.readThread(supervisorId).catch(() => null);
  if (!supervisor || supervisor.archivedAt !== null) {
    return {
      woke: false, skipped: true, reason: "missing-supervisor",
      effectId: null, modeEpoch: captured, threadId: supervisorId,
    };
  }
  const ticketId = options.ticketId ?? evaluation.details?.rootTicketId ?? evaluation.targetTicketId ?? null;
  const windowId = options.windowId ?? `watch-${captured}`;
  const step = `watch:${evaluation.status}:${evaluation.targetTicketId ?? "stack"}:${evaluation.targetPrNumber ?? 0}`;
  const claim = await effects.beginEffect({
    ticketId, projectId, windowId, step, kind: "watch-wake", modeEpoch: captured,
  });
  if (claim.skip) {
    return {
      woke: false, skipped: true, duplicate: true, reason: "already-recorded",
      effectId: claim.effectId, modeEpoch: captured, threadId: supervisorId,
    };
  }
  const liveMode = await mode.getMode(projectId);
  if (Number(liveMode.modeEpoch) !== Number(captured)) {
    const refused = {
      woke: false, refused: true, reason: `Mode changed since this action was queued (epoch ${captured} -> ${liveMode.modeEpoch})`,
      effectId: claim.effectId, modeEpoch: captured, threadId: supervisorId,
    };
    await effects.completeEffect(claim.effectId, refused);
    return refused;
  }
  if (liveMode.mode === "manual") {
    const refused = {
      woke: false, refused: true, reason: "manual-mode",
      effectId: claim.effectId, modeEpoch: captured, threadId: supervisorId,
    };
    await effects.completeEffect(claim.effectId, refused);
    return refused;
  }
  const target = evaluation.targetPrNumber != null ? ` PR #${evaluation.targetPrNumber}` : "";
  const ticketText = evaluation.targetTicketId ? ` (${evaluation.targetTicketId})` : "";
  const message = `Stack watch ${evaluation.status}: ${evaluation.reason}${target}${ticketText}`;
  try {
    let outcome;
    if (typeof threads.sendIfIdle === "function") {
      outcome = await threads.sendIfIdle(supervisorId, message, { queueIfBusy: true });
    } else {
      await threads.send(supervisorId, message);
      outcome = { sent: true, queued: false };
    }
    const result = {
      woke: Boolean(outcome?.sent || outcome?.queued),
      sent: Boolean(outcome?.sent),
      queued: Boolean(outcome?.queued),
      reason: outcome?.reason ?? null,
      effectId: claim.effectId,
      modeEpoch: captured,
      threadId: supervisorId,
      status: evaluation.status,
    };
    await effects.completeEffect(claim.effectId, result);
    return result;
  } catch (error) {
    await effects.failEffect(claim.effectId, error);
    return {
      woke: false, failed: true, reason: error instanceof Error ? error.message : String(error),
      effectId: claim.effectId, modeEpoch: captured, threadId: supervisorId,
    };
  }
}

/** CLI entry: gather, evaluate, record an idempotent wake and send only actionable states. */
export async function runStackWatch(projectId, options = {}) {
  const capturedMode = await mode.getMode(projectId);
  const evaluation = await collectStackWatchState(projectId, options);
  const wake = await wakeOnStackEvaluation(projectId, evaluation, {
    ...options,
    modeEpoch: options.modeEpoch ?? capturedMode.modeEpoch,
  });
  return {
    projectId,
    ...evaluation,
    mode: capturedMode.mode,
    modeEpoch: capturedMode.modeEpoch,
    wake,
  };
}
