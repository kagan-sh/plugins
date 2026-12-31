import { acceptanceCriteria, looksLikeUserStory, USER_STORY_WARNING } from "./rules.js";
// @ts-check

/** Never a refusal: imported GitHub titles often read this way. */
export function noteTitle(result) {
  if (!result || typeof result !== "object" || typeof result.title !== "string" || result.titleWarning) return result;
  if (!looksLikeUserStory(result.title)) return result;
  return { ...result, titleWarning: USER_STORY_WARNING };
}

/** `--json` is one JSON document. Without it, the JSON stays for agents and the prose follows for people. */
export function formatResult(result, json) {
  if (result === undefined) return json ? "null\n" : "Done\n";
  const value = noteTitle(result);
  if (json) return `${JSON.stringify(value)}\n`;
  const warning = value && typeof value === "object" && typeof value.warning === "string" ? value.warning : "";
  const note = value && typeof value === "object" && typeof value.note === "string" ? value.note : "";
  const lines = prose(value);
  return `${JSON.stringify(value, null, 2)}\n${lines ? `${lines}\n` : ""}${note ? `${note}\n` : ""}${warning ? `${warning}\n` : ""}`;
}

export function prose(result) {
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.tickets) && Array.isArray(result.loose)) return boardLines(result);
  if (typeof result.status === "string" && Array.isArray(result.results)) return stackWatchLines(result);
  if (Array.isArray(result.stacks) && Object.hasOwn(result, "projectId")) return stackStatusLines(result);
  if (Object.hasOwn(result, "patchId") && typeof result.verdict === "string") return prVerdictLines(result);
  if (result.number != null && result.stage) return ticketLines(result);
  if (Object.hasOwn(result, "ageWarnDays")) return rulesLines(result);
  if (Object.hasOwn(result, "quiet") && Array.isArray(result.active)) return briefLines(result);
  if (typeof result.mode === "string" && Object.hasOwn(result, "modeEpoch")) return modeLines(result);
  return "";
}

export function stackStatusLines(result) {
  if (!result.stacks.length) return "No stacked pull requests in this project.";
  const lines = [];
  for (const stack of result.stacks) {
    lines.push(`Stack ${stack.ticketIds.join(" -> ")} ceiling ${stack.ceiling ?? "none"} verified ${stack.verifiedRun.length} of ${stack.prs.length}`);
    for (const pr of stack.prs) {
      const merge = pr.merged ? "merged" : pr.state ?? "unknown";
      const verdict = pr.verdict ? `${pr.verdict}${pr.stale ? ` stale (${pr.staleReason})` : pr.preserved ? " preserved" : ""}` : "no verdict";
      lines.push(`  #${pr.ticketNumber} PR #${pr.prNumber ?? "none"} ${merge} ${verdict} sha ${pr.headSha ?? "unknown"} patch ${pr.patchId ?? "unknown"}`);
    }
  }
  return lines.join("\n");
}

export function stackWatchLines(result) {
  const lines = [`Stack watch: ${result.status} - ${result.reason}`];
  if (result.targetTicketId) lines.push(`Target: ${result.targetTicketId}${result.targetPrNumber != null ? ` PR #${result.targetPrNumber}` : ""}`);
  if (result.wake) lines.push(`Wake: ${result.wake.woke ? result.wake.threadId : result.wake.reason ?? "none"}`);
  return lines.join("\n");
}

export function prVerdictLines(result) {
  return `PR verdict: ${result.verdict} for ${result.ticketId}${result.prNumber != null ? ` PR #${result.prNumber}` : ""} patch ${result.patchId}${result.stale ? ` (stale: ${result.staleReason})` : ""}`;
}

export function boardLines(board) {
  const lines = [...board.tickets].sort((a, b) => a.number - b.number).map(ticket => {
    const threads = (ticket.threads ?? []).length;
    return `${String(ticket.stage).padEnd(12)} #${String(ticket.number).padEnd(4)} ${ticket.title}  [${threads} thread${threads === 1 ? "" : "s"}]`;
  });
  if (board.loose.length) lines.push(`${board.loose.length} loose thread${board.loose.length === 1 ? "" : "s"} not on a ticket`);
  return lines.join("\n") || "No tickets or threads in this project.";
}

export function rulesLines(rules) {
  const lines = [
    `Age warning after ${rules.ageWarnDays} days in In progress or Review`,
    rules.wipLimit === null ? "No work-in-progress limit" : `Work-in-progress limit: ${rules.wipLimit} tickets in In progress`,
  ];
  if (rules.handoffWarnRatio != null || rules.handoffTurnEndRatio != null || rules.handoffHardRatio != null) {
    lines.push(`Handoff thresholds: warn ${rules.handoffWarnRatio ?? 0.35}, turn end ${rules.handoffTurnEndRatio ?? 0.5}, hard ${rules.handoffHardRatio ?? 0.7}`);
  }
  if (rules.handoffScope) lines.push(`Handoff scope: ${rules.handoffScope} (reserve ${rules.handoffReserveTokens ?? 24000})`);
  if (rules.gates) lines.push(`Gates: ${JSON.stringify(rules.gates)}`);
  if (rules.handoffRoleOverrides) lines.push(`Role overrides: ${JSON.stringify(rules.handoffRoleOverrides)}`);
  if (rules.roleProfiles) lines.push(`Role profiles: ${JSON.stringify(rules.roleProfiles)}`);
  return lines.join("\n");
}

export function modeLines(result) {
  const lines = [`Mode: ${result.mode} (epoch ${result.modeEpoch})`];
  lines.push(result.supervisorThreadId ? `Supervisor: ${result.supervisorThreadId}` : "Supervisor: none");
  return lines.join("\n");
}

export function briefLines(snapshot) {
  const lines = [];
  lines.push(`${snapshot.quiet ? "Quiet" : "Update"} · mode ${snapshot.mode} (epoch ${snapshot.modeEpoch})${snapshot.supervisorThreadId ? ` · supervisor ${snapshot.supervisorThreadId}` : ""}`);
  if (snapshot.wip) lines.push(`In progress: ${snapshot.wip.count}${snapshot.wip.limit != null ? ` of ${snapshot.wip.limit}` : ""}${snapshot.wip.over ? " (over limit)" : ""}`);
  if (snapshot.backlogTop?.length) lines.push(`Backlog top: ${snapshot.backlogTop.map(ticket => `#${ticket.number} ${ticket.title}`).join(", ")}`);
  for (const item of snapshot.active ?? []) {
    lines.push(`Active #${item.number} ${item.title} [${item.stage}] used ${item.usedTokens}/${item.contextSize} tokens${item.attention ? ` · ${item.attention}` : ""}${item.budgetLimited ? " · budget limited" : ""}${item.blockedReason ? ` · blocked: ${item.blockedReason}` : ""}`);
  }
  for (const escalation of snapshot.escalations ?? []) lines.push(`Escalation: ${escalation.text}`);
  for (const warning of snapshot.warnings ?? []) lines.push(`Warning: ${warning}`);
  return lines.join("\n");
}

export function ticketLines(result) {
  const lines = [];
  if (result.kind) lines.push(`Kind: ${result.kind}`);
  if (result.stage === "done" && result.resolution === "wont-do") lines.push("Won't do");
  if (result.backlogRank) lines.push(`Backlog rank ${result.backlogRank.position} of ${result.backlogRank.of}`);
  const counted = Object.hasOwn(result, "acceptanceCriteria") ? result.acceptanceCriteria : null;
  if (counted) lines.push(`Acceptance criteria: ${counted.done} of ${counted.total} done`);
  else if (result.kind === "story" && Object.hasOwn(result, "acceptanceCriteria")) lines.push("Acceptance criteria: none");
  else if (result.kind === "story" && typeof result.description === "string") {
    const live = acceptanceCriteria(result.description);
    if (live) lines.push(`Acceptance criteria: ${live.done} of ${live.total} done`);
  }
  if (result.startProblem) lines.push(`Can't leave Backlog yet: ${result.startProblem}.`);
  if (typeof result.daysInStage === "number") {
    const where = result.stage === "in-progress" ? "In progress" : `In ${result.stage}`;
    const stale = typeof result.ageWarnDays === "number" && result.daysInStage > result.ageWarnDays;
    lines.push(`${where} for ${result.daysInStage} day${result.daysInStage === 1 ? "" : "s"}${stale ? `, past the ${result.ageWarnDays}-day warning` : ""}`);
  }
  if (result.wip) lines.push(`In progress holds ${result.wip.count} of a limit of ${result.wip.limit}${result.wip.count > result.wip.limit ? ", over the limit" : ""}`);
  if (typeof result.fixRounds === "number") lines.push(`Fix rounds: ${result.fixRounds} of ${result.maxFixRounds ?? 2}`);
  if (typeof result.handoffRollovers === "number") lines.push(`Handoff rollovers: ${result.handoffRollovers} of ${result.maxHandoffRollovers ?? 3}`);
  if (result.budgetTokens != null) lines.push(`Token budget: ${result.tokensUsed ?? 0} of ${result.budgetTokens}${result.budgetLimited ? " (limited)" : ""}`);
  if (result.blockedReason) lines.push(`Blocked: ${result.blockedReason}`);
  if (result.handoff?.status) lines.push(`Handoff: ${result.handoff.status}${result.handoff.error ? ` — ${result.handoff.error}` : ""}`);
  if (result.titleWarning) lines.push(result.titleWarning);
  if (result.prNumber != null) lines.push(`Pull request: #${result.prNumber}`);
  if (result.stackParentTicketId) lines.push(`Stack parent: ${result.stackParentTicketId}`);
  if (result.stackBaseBranch) lines.push(`Stack base: ${result.stackBaseBranch}`);
  if (result.parent) lines.push(`Sub-ticket of #${result.parent.number} ${result.parent.title} (${result.parent.stage})`);
  for (const blocker of result.blockedBy ?? []) if (blocker?.number != null) lines.push(`Blocked by #${blocker.number} ${blocker.title} (${blocker.stage})`);
  for (const blocked of result.blocks ?? []) if (blocked?.number != null) lines.push(`Blocks #${blocked.number} ${blocked.title} (${blocked.stage})`);
  for (const child of result.subTickets ?? []) {
    const blocked = (child.blockedBy ?? []).some(ref => ref.stage !== "done");
    const note = blocked ? "blocked" : child.stage === "done" ? "" : "ready";
    lines.push(`  Sub-ticket #${child.number} ${child.title} (${child.stage}${note ? `, ${note}` : ""})`);
  }
  for (const thread of result.threads ?? []) lines.push(`  ${thread.id}  ${String(thread.status).padEnd(8)} ${thread.title}`);
  for (const comment of result.comments ?? []) {
    const who = comment.threadId ? `${comment.persona ?? "thread"} ${comment.threadId}` : comment.githubLogin ? `@${comment.githubLogin} on GitHub` : "You";
    lines.push("", `Comment by ${who}, ${new Date(comment.createdAt).toISOString()}:`, comment.body);
  }
  return lines.join("\n");
}
