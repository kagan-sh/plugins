// @ts-check
import { normalizeFootprints, normalizeRoleProfiles, parseKind } from "./rules.js";
import { settings } from "kagan/host";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import * as boardData from "./board-data.js";
import * as handoff from "./handoff.js";
import * as github from "./github.js";
import * as mode from "./mode.js";
import * as brief from "./brief.js";
import * as autoMode from "./auto-mode.js";
import * as stack from "./stack.js";
import { collectWorktreeInfo } from "./worktree.js";
import { stage } from "./model.js";
import "./supervisor-wake.js";

const blockerRefs = (value) => String(value ?? "").split(",").map(part => part.trim()).filter(Boolean);

async function resolveAll(value, context) {
  const ids = [];
  for (const part of blockerRefs(value)) ids.push((await store.resolveTicket(part, context)).id);
  return ids;
}

async function actorRole(job) {
  if (!job?.threadId) return null;
  const stored = await store.threadRole(job.threadId).catch(() => null);
  if (stored) return stored;
  const thread = await threads.get(job.threadId).catch(() => null);
  return thread?.metadata?.role ?? thread?.role ?? null;
}

async function assertNotReviewer(job, action) {
  if (await actorRole(job) === "reviewer") throw new Error(`A reviewer thread is read-only and cannot ${action}.`);
  return false;
}

const RULE_FLAGS = ["warn-days", "wip-limit", "handoff-warn-ratio", "handoff-turn-end-ratio", "handoff-hard-ratio", "handoff-reserve-tokens", "handoff-scope", "handoff-role", "gates", "role-profiles", "reconcile"];

export async function listCommand(_job, ctx) {
  return boardData.board([ctx.project()]);
}

function parseJsonFlag(value, name) {
  try { return JSON.parse(String(value)); } catch { throw new Error(`${name} must be valid JSON`); }
}

export async function rulesCommand(job, ctx) {
  const id = ctx.project();
  const changing = RULE_FLAGS.some(flag => ctx.flags[flag] !== undefined);
  if (!changing) return store.boardRules(id);
  await assertNotReviewer(job, "change board rules");
  /** @type {{ageWarnDays?: number, wipLimit?: number | null, gates?: any, reconcile?: boolean, handoffWarnRatio?: number, handoffTurnEndRatio?: number, handoffHardRatio?: number, handoffReserveTokens?: number, handoffScope?: string, handoffRoleOverrides?: any, roleProfiles?: any}} */
  const change = {};
  if (ctx.flags["warn-days"] !== undefined) change.ageWarnDays = Number(ctx.flags["warn-days"]);
  if (ctx.flags["wip-limit"] !== undefined) change.wipLimit = ctx.flags["wip-limit"] === "off" ? null : Number(ctx.flags["wip-limit"]);
  if (ctx.flags.gates !== undefined) change.gates = parseJsonFlag(ctx.flags.gates, "--gates");
  if (ctx.flags.reconcile !== undefined) {
    const raw = String(ctx.flags.reconcile).trim().toLowerCase();
    if (raw !== "on" && raw !== "off") throw new Error("--reconcile must be on or off");
    change.reconcile = raw === "on";
  }
  if (ctx.flags["role-profiles"] !== undefined) {
    const raw = String(ctx.flags["role-profiles"]).trim();
    change.roleProfiles = raw === "" || raw.toLowerCase() === "null"
      ? null
      : normalizeRoleProfiles(parseJsonFlag(raw, "--role-profiles"));
  }
  const thresholds = {};
  if (ctx.flags["handoff-warn-ratio"] !== undefined) thresholds.handoffWarnRatio = Number(ctx.flags["handoff-warn-ratio"]);
  if (ctx.flags["handoff-turn-end-ratio"] !== undefined) thresholds.handoffTurnEndRatio = Number(ctx.flags["handoff-turn-end-ratio"]);
  if (ctx.flags["handoff-hard-ratio"] !== undefined) thresholds.handoffHardRatio = Number(ctx.flags["handoff-hard-ratio"]);
  if (ctx.flags["handoff-reserve-tokens"] !== undefined) thresholds.handoffReserveTokens = Number(ctx.flags["handoff-reserve-tokens"]);
  if (ctx.flags["handoff-scope"] !== undefined) thresholds.handoffScope = String(ctx.flags["handoff-scope"]);
  if (ctx.flags["handoff-role"] !== undefined) {
    if (!Object.keys(thresholds).length) throw new Error("--handoff-role needs a handoff threshold flag");
    const role = String(ctx.flags["handoff-role"]);
    const current = await store.boardRules(id);
    const overrides = { ...(current.handoffRoleOverrides ?? {}) };
    overrides[role] = { ...(overrides[role] ?? {}), ...thresholds };
    change.handoffRoleOverrides = overrides;
  } else Object.assign(change, thresholds);
  return store.setBoardRules(id, change);
}

export async function modeCommand(job, ctx) {
  const id = ctx.project();
  const changed = ctx.args.length > 0 || ctx.flags.supervisor !== undefined || ctx.flags.reason !== undefined;
  if (!changed) return mode.getMode(id);
  await assertNotReviewer(job, "change the project mode");
  const wanted = ctx.args[0];
  if (ctx.args.length > 1) throw new Error("Usage: mode [manual|supervised|auto] [--supervisor <thread-id|none>] [--reason <text>]");
  if (wanted !== undefined && !mode.MODES.includes(wanted)) throw new Error("Mode must be manual, supervised, or auto");
  return mode.setMode(id, {
    mode: wanted,
    supervisorThreadId: ctx.flags.supervisor,
    reason: ctx.flags.reason,
    actorThreadId: job.threadId ?? null,
  });
}

export async function briefCommand(_job, ctx) {
  if (ctx.flags.ticket !== undefined) {
    const target = await store.resolveTicket(ctx.flags.ticket, ctx.ticketContext);
    return brief.ticketBrief(target.projectId, target.id);
  }
  return brief.brief(ctx.project(), { ack: true });
}

export async function moveCommand(job, ctx) {
  if (ctx.args.length < 1 || ctx.args.length > 2) throw new Error("Usage: move <stage> [ticket] [--wont-do]");
  const wanted = stage(ctx.args[0]);
  const resolution = ctx.flags["wont-do"] ? "wont-do" : "done";
  if (ctx.flags["wont-do"] && wanted !== "done") throw new Error("--wont-do only goes with move done");
  const t = await store.resolveTicket(ctx.args[1], ctx.ticketContext);
  const role = await actorRole(job);
  if (role === "reviewer") {
    if (wanted === "done") throw new Error("A reviewer thread is read-only and cannot move a ticket to Done.");
    if (wanted === "backlog" && t.stage === "in-progress") throw new Error("A reviewer thread is read-only and cannot move a ticket from In progress to Backlog.");
  }
  if (wanted === "done" && job.threadId && settings().agentMoveToDone !== true) throw new Error("Agents can move tickets to Done is off");
  if (job.threadId && settings().agentAutoApproveMoves === false) {
    if (ctx.flags["wont-do"]) throw new Error("Won't do cannot be proposed while moves wait for approval. Run `kg kanban move done` and tell the person to pick Won't do when they accept.");
    await store.proposeMove(t.id, wanted, { actorThreadId: job.threadId ?? null });
    return { proposed: true, stage: wanted, id: t.id, number: t.number, title: t.title, note: `Proposed moving #${t.number} ${t.title} to ${wanted}. The person accepts it on the board.` };
  }
  return store.moveTicket(t.id, wanted, resolution, { actorThreadId: job.threadId ?? null, override: ctx.flags.override === true });
}

export async function reposCommand(job, ctx) {
  const [action, repo, number] = ctx.args;
  if (action === "list") return store.listRepos(ctx.project());
  if (action === "issues") return github.listIssues(ctx.project(), ctx.flags);
  if (action !== "link" && action !== "unlink" && action !== "import") throw new Error("Usage: repos <list|link|unlink|issues|import>");
  await assertNotReviewer(job, "change linked repositories");
  if (!repo) throw new Error("Name a repository");
  if (action === "link") return store.linkRepo(ctx.project(), await github.normalizeRepo(repo));
  if (action === "unlink") return store.unlinkRepo(ctx.project(), repo);
  if (action === "import") return github.importIssue(ctx.project(), await github.normalizeRepo(repo), Number(number), { proposed: Boolean(job.threadId && settings().agentAutoApproveAdds !== true), actorThreadId: job.threadId ?? null });
  throw new Error("Usage: repos <list|link|unlink|issues|import>");
}

export async function ticketCommand(job, ctx) {
  const [action, ref, ...rest] = ctx.args;
  const role = await actorRole(job);
  if (role === "reviewer" && !["show", "comment", "verdict"].includes(action)) {
    throw new Error(`A reviewer thread is read-only and cannot run ticket ${action ?? ""}.`);
  }
  const handler = {
    add: () => addTicket(job, ctx, [ref, ...rest]),
    new: () => newTicket(job, ctx, ref),
    detach: () => store.detach(ctx.thread(ref)),
    remove: () => removeThread(job, ctx, ref),
    show: async () => boardData.detail((await ticket(ctx, ref)).id),
    attach: async () => {
      const target = await ticket(ctx, ref);
      const threadId = ctx.thread(rest[0]);
      const result = await store.attach(target.id, threadId, null, ctx.flags.role ?? null);
      await autoMode.applyForThread(threadId, { projectId: target.projectId });
      return result;
    },
    delete: () => deleteTicket(job, ctx, ref),
    edit: () => editTicket(ctx, ref, job),
    rank: () => rankTicket(ctx, ref),
    block: () => setBlock(ctx, ref, "block"),
    unblock: () => setBlock(ctx, ref, "unblock"),
    comment: () => comment(ctx, ref, rest),
    parent: () => parentTicket(ctx, ref),
    start: () => startTicketThread(ctx, ref),
    handoff: async () => handoff.startHandoff((await ticket(ctx, ref)).id, { ...ctx.flags, sourceThreadIds: rest.length ? rest : [ctx.thread()], consolidate: false }),
    consolidate: async () => handoff.startHandoff((await ticket(ctx, ref)).id, { ...ctx.flags, sourceThreadIds: rest.length ? rest : [ctx.thread()], consolidate: true }),
    followup: () => followupTicket(job, ctx, ref, rest),
    verdict: () => verdictTicket(job, ctx, ref, rest),
  }[action];
  if (!handler) throw new Error(`Unknown ticket command ${action ?? ""}`);
  return handler();
}

async function ticket(ctx, ref) {
  return store.resolveTicket(ref, ctx.ticketContext);
}

export async function startTicketThread(ctx, ref, start = handoff.startThread) {
  const target = await ticket(ctx, ref);
  const { send, ...options } = ctx.flags;
  if (send) {
    const projectMode = await mode.getMode(target.projectId);
    if (projectMode.mode === "manual") throw new Error("--send needs a supervised or auto project mode; manual mode does not send prompts automatically");
    options.autoSend = true;
  }
  return start(target.id, options);
}

function ticketsFootprints(flags) {
  if (flags.footprint === undefined) return undefined;
  const raw = Array.isArray(flags.footprint) ? flags.footprint : [flags.footprint];
  const parts = raw.flatMap(value => String(value).split(",")).map(value => value.trim()).filter(Boolean);
  if (parts.length === 1 && /^(none|null)$/i.test(parts[0])) return [];
  return normalizeFootprints(parts);
}

function ticketLimitsFromFlags(flags) {
  /** @type {Record<string, any>} */
  const out = {};
  if (flags["budget-tokens"] !== undefined) out.budgetTokens = flags["budget-tokens"] === "none" ? null : Number(flags["budget-tokens"]);
  if (flags["max-fix-rounds"] !== undefined) out.maxFixRounds = Number(flags["max-fix-rounds"]);
  if (flags["max-handoff-rollovers"] !== undefined) out.maxHandoffRollovers = Number(flags["max-handoff-rollovers"]);
  if (flags.gates !== undefined) out.gates = parseJsonFlag(flags.gates, "--gates");
  if (flags.footprint !== undefined) out.footprints = ticketsFootprints(flags);
  return out;
}

async function addTicket(job, ctx, words) {
  if (!words[0]) throw new Error("Usage: ticket add <title> [--kind <story|bug|task>] [--parent <ticket>] [--blocked-by <ticket>[,<ticket>...]]");
  const kind = ctx.flags.kind === undefined ? "story" : parseKind(ctx.flags.kind);
  const wanted = stage(ctx.flags.stage ?? "backlog");
  if (wanted === "done") throw new Error("Create a ticket before moving it to Done");
  const parentId = ctx.flags.parent === undefined ? null : (await store.resolveTicket(ctx.flags.parent, ctx.ticketContext)).id;
  const proposed = Boolean(job.threadId && settings().agentAutoApproveAdds !== true);
  const created = await store.createTicket({
    projectId: ctx.project(), title: words.join(" "), description: ctx.flags.desc, stage: wanted, kind,
    blockerIds: await resolveAll(ctx.flags["blocked-by"], ctx.ticketContext), parentId, proposed, checkStart: true,
    actorThreadId: job.threadId ?? null,
    ...ticketLimitsFromFlags(ctx.flags),
  });
  return { ...created, note: proposed ? `Proposed #${created.number} ${created.title}. The person accepts it on the board.` : `Created #${created.number} ${created.title}.` };
}

async function newTicket(job, ctx, ref) {
  const threadId = ctx.thread(ref);
  if (!threadId) throw new Error("Name a thread or pass a thread id");
  const t = await threads.get(threadId);
  const existing = await store.ticketOfThread(t.id);
  if (existing) throw new Error(`${t.id} is already on #${existing.number}. Run \`kg kanban ticket detach\` first.`);
  const kind = ctx.flags.kind === undefined ? "story" : parseKind(ctx.flags.kind);
  const proposed = Boolean(job.threadId && settings().agentAutoApproveAdds !== true);
  const created = await store.createTicket({
    projectId: ctx.ticketContext.projectId ?? t.projectId, title: t.title, threadId: t.id, stage: ctx.flags.stage, kind, checkStart: true, proposed,
    role: ctx.flags.role ?? null, actorThreadId: job.threadId ?? null, ...ticketLimitsFromFlags(ctx.flags),
  });
  await autoMode.applyForThread(t.id, { projectId: created.projectId ?? t.projectId });
  return { ...created, note: proposed ? `Proposed #${created.number} ${created.title} with thread ${t.id}. The person accepts it on the board.` : `Created #${created.number} ${created.title} with thread ${t.id}.` };
}

async function removeThread(job, ctx, ref) {
  const threadId = ctx.thread(ref);
  if (job.threadId && threadId !== job.threadId && settings().agentMoveToDone !== true) throw new Error("Archiving another thread is not something an agent does. Ask the person to archive it.");
  return threads.archive(threadId);
}

async function deleteTicket(job, ctx, ref) {
  if (job.threadId && settings().agentMoveToDone !== true) throw new Error("Deleting a ticket from the agent CLI needs Agents can move to Done (archives threads)");
  return store.deleteTicket((await ticket(ctx, ref)).id);
}

async function editTicket(ctx, ref, job) {
  const hasLimit = ctx.flags["budget-tokens"] !== undefined || ctx.flags["max-fix-rounds"] !== undefined || ctx.flags["max-handoff-rollovers"] !== undefined || ctx.flags.gates !== undefined || ctx.flags.footprint !== undefined;
  if (ctx.flags.title === undefined && ctx.flags.desc === undefined && ctx.flags.kind === undefined && !hasLimit) throw new Error("Supply --title, --desc, --kind, --budget-tokens, --max-fix-rounds, --max-handoff-rollovers, --gates, or --footprint");
  const t = await ticket(ctx, ref);
  return store.editTicket(t.id, {
    title: ctx.flags.title, description: ctx.flags.desc,
    kind: ctx.flags.kind === undefined ? undefined : parseKind(ctx.flags.kind, true),
    ...ticketLimitsFromFlags(ctx.flags),
  }, { actorThreadId: job?.threadId ?? null });
}

async function followupTicket(job, ctx, ref, words) {
  if (!words.length) throw new Error("Usage: ticket followup <done-ticket> <title>");
  const source = await ticket(ctx, ref);
  const kind = ctx.flags.kind === undefined ? "task" : parseKind(ctx.flags.kind);
  const proposed = Boolean(job.threadId && settings().agentAutoApproveAdds !== true);
  const created = await store.followupTicket(source.id, { title: words.join(" "), kind, proposed, actorThreadId: job.threadId ?? null, ...ticketLimitsFromFlags(ctx.flags) });
  return { ...created, note: `Created follow-up #${created.number} ${created.title} in Backlog under #${source.number}.` };
}

async function verdictTicket(job, ctx, ref, words) {
  const t = await ticket(ctx, ref);
  const raw = String(words[0] ?? ctx.flags.verdict ?? "").trim().toLowerCase().replace(/_/g, "-");
  const verdict = raw === "approve" || raw === "approved" ? "APPROVE"
    : raw === "request-changes" || raw === "changes" ? "REQUEST_CHANGES"
      : raw === "reject" || raw === "rejected" ? "REJECT" : null;
  if (!verdict) throw new Error("Usage: ticket verdict <ticket> <approve|request-changes|reject> [--sha <sha>] [--note <text>]");
  const headSha = ctx.flags.sha ?? (await collectWorktreeInfo(t)).headSha ?? null;
  const note = ctx.flags.note ?? null;
  const body = `${verdict}${headSha ? ` ${headSha}` : ""}${note ? ` — ${note}` : ""}`;
  return store.recordVerdict(t.id, { verdict, threadId: job.threadId ?? null, actorThreadId: job.threadId ?? null, headSha, note, commentBody: body });
}

async function rankTicket(ctx, ref) {
  const place = ctx.flags.top ? { top: true }
    : ctx.flags.bottom ? { bottom: true }
      : ctx.flags.before ? { before: (await store.resolveTicket(ctx.flags.before, ctx.ticketContext)).id }
        : ctx.flags.after ? { after: (await store.resolveTicket(ctx.flags.after, ctx.ticketContext)).id }
          : null;
  if (!place) throw new Error("Usage: ticket rank <ticket> (--top | --bottom | --before <ticket> | --after <ticket>)");
  const t = await ticket(ctx, ref);
  const ranked = await store.rankTicket(t.id, place);
  return { ...ranked, backlogRank: await store.backlogPlace(t.id) };
}

async function setBlock(ctx, ref, action) {
  if (!String(ctx.flags.by ?? "").trim()) throw new Error(`Usage: ticket ${action} <ticket> --by <ticket>[,<ticket>...]`);
  const t = await ticket(ctx, ref);
  for (const blockerId of await resolveAll(ctx.flags.by, ctx.ticketContext)) {
    if (action === "block") await store.blockTicket(t.id, blockerId);
    else await store.unblockTicket(t.id, blockerId);
  }
  return boardData.detail(t.id);
}

async function comment(ctx, ref, words) {
  const t = await ticket(ctx, ref);
  return store.addComment(t.id, { body: words.join(" "), threadId: ctx.ticketContext.threadId });
}

async function parentTicket(ctx, ref) {
  const clear = Boolean(ctx.flags.none) || ctx.args.includes("none");
  if (ctx.flags.to === undefined && !clear) throw new Error("Usage: ticket parent <ticket> (--to <ticket> | --none)");
  if (ctx.flags.to !== undefined && clear) throw new Error("Give --to or --none, not both");
  const parent = clear ? null : (await store.resolveTicket(ctx.flags.to, ctx.ticketContext)).id;
  const t = await ticket(ctx, ref);
  return store.setParent(t.id, parent);
}

export async function stackCommand(job, ctx) {
  const [action, ...rest] = ctx.args;
  if (action === "status") {
    if (rest.length) throw new Error("Usage: stack status [--project <id>] [--json]");
    return stack.stackStatus(ctx.project());
  }
  if (action === "link") {
    const ref = rest[0];
    if (!ref || rest.length > 1) throw new Error("Usage: stack link <ticket> --pr <number> [--parent-ticket <ticket>] [--base <branch>]");
    await assertNotReviewer(job, "link a stacked pull request");
    const ticket = await store.resolveTicket(ref, ctx.ticketContext);
    const rawParent = ctx.flags["parent-ticket"];
    const parentTicketId = rawParent === undefined
      ? undefined
      : rawParent === null || rawParent === "" || rawParent === "none"
        ? null
        : (await store.resolveTicket(rawParent, ctx.ticketContext)).id;
    return stack.linkStack(ticket.id, {
      prNumber: ctx.flags.pr,
      parentTicketId,
      baseBranch: ctx.flags.base,
    });
  }
  if (action === "verdict") {
    const [ref, raw] = rest;
    if (!ref || !raw || rest.length > 2) throw new Error("Usage: stack verdict <ticket> <pass|pass-notes|fail> [--notes <text>] [--base <branch>] [--head <sha>]");
    const ticket = await store.resolveTicket(ref, ctx.ticketContext);
    return stack.recordPrVerdict(ticket.id, {
      verdict: raw,
      notes: ctx.flags.notes ?? ctx.flags.note ?? null,
      base: ctx.flags.base,
      baseBranch: ctx.flags.base,
      head: ctx.flags.head,
      threadId: job.threadId ?? null,
      human: !job.threadId,
    });
  }
  if (action === "watch") {
    if (rest.length) throw new Error("Usage: stack watch [--project <id>] [--timeout-minutes <n>] [--json]");
    let timeoutMs = 30 * 60_000;
    if (ctx.flags["timeout-minutes"] !== undefined) {
      const minutes = Number(ctx.flags["timeout-minutes"]);
      if (!Number.isFinite(minutes) || minutes < 0) throw new Error("--timeout-minutes must be a non-negative number");
      timeoutMs = minutes * 60_000;
    }
    return stack.runStackWatch(ctx.project(), { timeoutMs });
  }
  throw new Error("Usage: stack <status|link|verdict|watch> ...");
}
