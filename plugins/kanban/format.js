import { acceptanceCriteria, looksLikeUserStory, USER_STORY_WARNING } from "./rules.js";
// @ts-check

/** Never a refusal: imported GitHub titles often read this way. */
export function noteTitle(result) {
  if (!result || typeof result !== "object" || typeof result.title !== "string" || result.titleWarning) return result;
  if (!looksLikeUserStory(result.title)) return result;
  return { ...result, titleWarning: USER_STORY_WARNING };
}

export const COMMAND_USAGE = {
  list: "list [--project <id>] [--json]",
  brief: "brief [--project <id>] [--ticket <ticket>] [--json]",
  mode: "mode [manual|supervised|auto] [--supervisor <thread-id|none>] [--reason <text>] [--project <id>] [--json]",
  rules: "rules [--warn-days <n>] [--wip-limit <n|off>] [--gates <json>] [--reconcile <on|off>] [--handoff-warn-ratio <r>] [--handoff-turn-end-ratio <r>] [--handoff-hard-ratio <r>] [--handoff-reserve-tokens <n>] [--handoff-scope <total|after-prefix>] [--handoff-role <role>] [--role-profiles <json>] [--project <id>] [--json]",
  move: "move <backlog|in-progress|review|done> [ticket] [--wont-do] [--override] [--json]",
  ticket: "ticket <action> [options] [--json]",
  repos: "repos <list|link|unlink|issues|import> [repo] [number] [--project <id>] [--query <text>] [--label <label>] [--assignee <login>] [--author <login>] [--json]",
  stack: "stack <status|watch|link|verdict> [ticket] [verdict] [--project <id>] [--pr <n>] [--parent-ticket <t>] [--base <b>] [--head <sha>] [--timeout-minutes <n>] [--json]",
};

export const TICKET_ACTION_USAGE = {
  add: "ticket add <title> [--desc <text>] [--kind <story|bug|task>] [--parent <ticket>] [--blocked-by <ticket>[,<ticket>...]] [--stage <stage>] [--budget-tokens <n|none>] [--max-fix-rounds <n>] [--max-handoff-rollovers <n>] [--gates <json>] [--footprint <scope>] [--json]",
  new: "ticket new [thread-id] [--kind <story|bug|task>] [--stage <stage>] [--role <role>] [--budget-tokens <n|none>] [--max-fix-rounds <n>] [--max-handoff-rollovers <n>] [--gates <json>] [--footprint <scope>] [--json]",
  detach: "ticket detach [thread-id] [--json]",
  remove: "ticket remove [thread-id] [--json]",
  show: "ticket show [ticket] [--json]",
  attach: "ticket attach <ticket> [thread-id] [--role <role>] [--json]",
  delete: "ticket delete <ticket> [--json]",
  edit: "ticket edit <ticket> [--title <text>] [--desc <text>] [--kind <kind>] [--budget-tokens <n|none>] [--max-fix-rounds <n>] [--max-handoff-rollovers <n>] [--gates <json>] [--footprint <scope>] [--json]",
  rank: "ticket rank <ticket> (--top | --bottom | --before <ticket> | --after <ticket>) [--json]",
  block: "ticket block <ticket> --by <ticket>[,<ticket>...] [--json]",
  unblock: "ticket unblock <ticket> --by <ticket>[,<ticket>...] [--json]",
  comment: "ticket comment <ticket> <text> [--json]",
  parent: "ticket parent <ticket> (--to <ticket> | --none) [--json]",
  start: "ticket start <ticket> [--persona <name>] [--prompt <text>] [--role <role>] [--send] [--json]",
  handoff: "ticket handoff <ticket> [thread-id...] [--persona <name>] [--prompt <text>] [--consolidate] [--json]",
  consolidate: "ticket consolidate <ticket> [thread-id...] [--persona <name>] [--prompt <text>] [--json]",
  followup: "ticket followup <done-ticket> <title> [--kind <story|bug|task>] [--budget-tokens <n|none>] [--max-fix-rounds <n>] [--max-handoff-rollovers <n>] [--gates <json>] [--footprint <scope>] [--json]",
  verdict: "ticket verdict <ticket> <approve|request-changes|reject> [--sha <sha>] [--note <text>] [--json]",
};

function topLevelHelp() {
  const lines = ["Usage: kg kanban <command> [options]", "", "Commands:"];
  for (const usage of Object.values(COMMAND_USAGE)) lines.push(`  kg kanban ${usage}`);
  lines.push("", "Every command accepts --help or -h.");
  return lines.join("\n");
}

/** Concise usage for one command, one ticket action, or every command. */
export function helpText(command, args = []) {
  const name = String(command ?? "").trim();
  if (!name || name === "help" || name === "--help" || name === "-h") return topLevelHelp();
  if (name === "ticket") {
    const action = typeof args[0] === "string" ? args[0].trim() : "";
    if (action) {
      if (Object.hasOwn(TICKET_ACTION_USAGE, action)) {
        const lines = [`Usage: kg kanban ${TICKET_ACTION_USAGE[action]}`];
        if (action === "start") lines.push("--send sends the pasted prompt automatically. It needs supervised or auto mode.");
        return lines.join("\n");
      }
      return `Usage: kg kanban ${COMMAND_USAGE.ticket}\nUnknown ticket action ${action}.`;
    }
    const lines = [`Usage: kg kanban ${COMMAND_USAGE.ticket}`, "", "Actions:"];
    for (const usage of Object.values(TICKET_ACTION_USAGE)) lines.push(`  kg kanban ${usage}`);
    return lines.join("\n");
  }
  if (Object.hasOwn(COMMAND_USAGE, name)) return `Usage: kg kanban ${COMMAND_USAGE[name]}`;
  return `Unknown command ${name}.\n\n${topLevelHelp()}`;
}

/** `--json` is one JSON document. Without it, the JSON stays for agents and the prose follows for people. */
export function formatResult(result, json) {
  if (result && typeof result === "object" && typeof result.help === "string") return `${result.help}\n`;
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
  if (result.scoped === true && result.ticket && typeof result.ticket === "object") return ticketBriefLines(result);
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
    `Deterministic reconciler: ${rules.reconcile ? "on" : "off"}`,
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

export function ticketBriefLines(result) {
  const lines = [`Ticket brief for #${result.ticket.number} ${result.ticket.title} (${result.ticket.stage}) · mode ${result.mode} (epoch ${result.modeEpoch})`];
  for (const collision of result.footprintCollisions ?? []) {
    lines.push(`Footprint collision with #${collision.number} ${collision.title}: ${collision.overlap.map(pair => `${pair.left} vs ${pair.right}`).join(", ")}`);
  }
  const diagnostic = result.gateDiagnostics?.latest ?? null;
  if (diagnostic?.problem) lines.push(`Gate diagnostic (${diagnostic.transition ?? "gate"}): ${diagnostic.problem}`);
  for (const thread of result.activeThreads ?? []) {
    lines.push(`Thread ${thread.id} [${thread.role}] ${thread.status} used ${thread.usedTokens ?? 0}/${thread.contextSize ?? 0} tokens${thread.attention ? ` · ${thread.attention}` : ""}`);
  }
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
