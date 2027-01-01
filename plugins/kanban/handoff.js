// @ts-check
import { query, run } from "kagan/database";
import { run as exec } from "kagan/process";
import * as threads from "kagan/threads";
import { log, openThread, pasteIntoThread, settings, toast } from "kagan/host";
import { personaBody } from "./personas.js";
import { moveScope, planHandoff, resolveHandoffOptions, threadStartupInput, withSettleStep } from "./model.js";
import { authoritativeState, composeHandoffBody, extractHandoff, handoffResumes, handoffSection, successorPrompt, supervisorHandoffSummary, supervisorSuccessorPrompt } from "./handoff-model.js";
import * as store from "./store.js";
import * as handoffStore from "./store-handoff.js";
import * as effects from "./effects.js";
import * as queueForward from "./queue-forward.js";
import * as telemetry from "./telemetry.js";
import * as mode from "./mode.js";
import * as autoMode from "./auto-mode.js";
import * as gates from "./gates.js";
import * as busy from "./busy.js";
import * as github from "./github.js";
import { collectWorktreeInfo } from "./worktree.js";
export { HANDOFF_STATUSES, normalizeHandoffStatus } from "./store.js";
import { classifyError } from "./failure.js";
import { resolveRoleProfile } from "./rules.js";

export const HANDOFF_INSTRUCTIONS = `The person is handing this ticket's work to a new thread. Reply now with a handoff for it and do no other work in this reply. The board saves only this section, as a comment on the ticket that later threads read, so it must stand on its own.

Before writing ## Handoff:
- Stop at a safe, atomic step. Finish or clearly name anything still in flight.
- Cancel any nested subagents you started; do not leave background work running for the next thread.
- Do not push or open a pull request unless the person asked for it.
- Commit any uncommitted edits in the worktree as ONE commit whose subject starts with "wip:" (note in the body if checks are red or the tree is broken). Leave the worktree clean if you can.

Start it with the line ## Handoff, then use these ### sections in this order. Goal and Verified are required; leave out any other section that would be empty.

### Goal
The outcome this ticket is for, in one or two sentences.
### Completed
What changed, grouped by concern, with file paths, commits, or links.
### Verified
The evidence that it works: tests run and their result, commands, traces, or checks done by hand. Then list what is still unverified. Written code that was not run is unverified. If nothing was verified, say so.
### Decisions
Each decision with its reason, and alternatives rejected.
### Next
The next concrete steps, in order.
### Blocked
Each open question that stops the work: the exact question, who decides, and by when it is needed. Put anything unclear here instead of guessing.
### Safe to Pick Up
Work someone else can do now without waiting on the blocked items.

Rules:
- Only what actually happened. Never invent decisions, changes, or context.
- Keep signal: decisions with reasons, the solution adopted (not the journey), settings and versions that matter, constraints found, file paths, anything the next thread would otherwise rediscover.
- Drop noise: corrections and retries (keep the final version), long tool output (summarise it), settled back-and-forth (keep the outcome).
- Keep a dead end only when it reveals a constraint: one sentence on what was tried, why it failed, and what it means.
- Write in the third person.`;

const BUSY = new Set(["active", "starting", "stopping", "pending"]);
const STALE_MS = 60 * 60_000;

/** Sends the ask now, or once a busy thread finishes its turn. Never awaits a long timer. */
async function askForHandoff(threadId, text) {
  try {
    if (typeof threads.sendIfIdle === "function") {
      const result = await threads.sendIfIdle(threadId, text, { queueIfBusy: true });
      if (!result?.sent && !result?.queued) throw new Error(result?.reason ? String(result.reason) : `${threadId} could not accept the handoff request`);
    } else {
      await threads.send(threadId, text);
    }
    await telemetry.markPromptInjected(threadId);
    return true;
  } catch (error) {
    await handoffStore.writeHandoffFailureFor(threadId, error);
    return false;
  }
}

async function outputSince(threadId, baseline) {
  const { output } = await threads.output(threadId);
  return String(output ?? "").slice(Math.max(0, Number(baseline) || 0));
}

async function ticketScope(ticket) {
  const links = (await query("SELECT thread_id FROM ticket_thread WHERE ticket_id = ?", [ticket.id])).map(row => ({ threadId: String(row.thread_id) }));
  const blockedBy = (await query("SELECT t.id, t.stage FROM ticket_block b JOIN ticket t ON t.id = b.blocker_id WHERE b.blocked_id = ?", [ticket.id])).map(row => ({ id: String(row.id), stage: String(row.stage) }));
  return moveScope({ ...ticket, links, blockedBy });
}

async function stateForTicket(ticket) {
  const [worktree, scope, pr] = await Promise.all([
    collectWorktreeInfo(ticket),
    ticketScope(ticket),
    github.pullRequests(ticket).catch(() => null),
  ]);
  const checks = pr?.pulls?.find(pull => pull.checks)?.checks ?? null;
  return { worktree, moveScope: scope, prChecks: checks };
}

async function archiveFailedThread(threadId) {
  if (threadId === null || threadId === undefined || String(threadId) === "") return;
  try {
    await threads.archive(String(threadId));
  } catch (error) {
    log("warn", `Couldn't archive failed thread ${threadId}: ${error}`);
  }
}

function failedThreadError(thread) {
  return new Error(`Thread ${thread?.id ?? "unknown"} failed to start`);
}

/** Runs the post-spawn settle; a failed or error-status thread is archived before the failure surfaces. */
async function settleOrArchive(ticket, thread, options) {
  try {
    if (String(thread?.status) === "error") throw failedThreadError(thread);
    await settleSpawnedThread(ticket, thread, options);
    const fresh = await threads.get(thread.id).catch(() => thread);
    if (String(fresh?.status) === "error") throw failedThreadError(thread);
  } catch (error) {
    await archiveFailedThread(thread?.id);
    throw error;
  }
}

/** @param {any} ticket @param {any} thread @param {{persona?: string | null, role?: string | null, prompt?: string, personaText?: string, announce?: boolean, autoSend?: boolean, progress?: Record<string, boolean>, onProgress?: (progress: Record<string, boolean>) => Promise<void> | void}} [options] */
async function settleSpawnedThread(ticket, thread, options = {}) {
  const persona = options.persona ?? null;
  const role = options.role ?? null;
  const autoSend = options.autoSend === true;
  /** @type {Record<string, boolean>} */
  let progress = { ...(options.progress ?? {}) };
  const save = async (step) => {
    progress = withSettleStep(progress, step);
    if (options.onProgress) await options.onProgress(progress);
  };

  if (!progress.attached) {
    const links = await handoffStore.ticketThreads(ticket.id);
    if (!links.some((row) => row.threadId === thread.id)) {
      await store.attachInner(ticket.id, thread.id, persona, role);
    }
    await save("attached");
  }
  if (!progress.env) {
    const fresh = await threads.get(thread.id);
    if (fresh.environmentId) {
      const env = await threads.environment(fresh.environmentId);
      if (env.provider === "worktree") {
        await run("UPDATE ticket SET environment_id = ? WHERE id = ? AND environment_id IS NULL", [env.id, ticket.id]);
      }
    }
    await save("env");
  }
  if (!progress.opened) {
    await openThread(thread.id);
    await save("opened");
  }
  if (!progress.pasted && !progress.sent) {
    const personaText = options.personaText !== undefined ? options.personaText : await personaBody(persona);
    const input = threadStartupInput({ personaText, prompt: options.prompt ?? "", ticketId: ticket.id });
    if (autoSend) {
      // Autonomous rollover and explicit send commands start work without a manual Enter.
      await threads.send(thread.id, input);
      await telemetry.markPromptInjected(thread.id, { ticketId: ticket.id, projectId: ticket.projectId });
      await save("sent");
    } else {
      // The person presses Enter, so a pasted handoff never counts as sent work.
      await pasteIntoThread(thread.id, input);
      await telemetry.markPromptInjected(thread.id, { ticketId: ticket.id, projectId: ticket.projectId });
      await save("pasted");
    }
  }
  if (!autoSend && options.announce !== false && !progress.toasted) {
    await toast(`Started #${ticket.number}. Press Enter in the new thread to send the pasted prompt.`);
    await save("toasted");
  }
  return progress;
}

/** Spawns a project supervisor successor with the supervisor role profile and its environment. */
export async function spawnSupervisorThread(projectId, options = {}) {
  const rules = await store.boardRules(projectId);
  const profile = resolveRoleProfile(rules.roleProfiles, "supervisor");
  const project = await threads.project(projectId);
  const spawnOptions = profile?.options ?? null;
  const program = String(profile?.program || settings().defaultProgram || "claude");
  /** @type {import("kagan/threads").EnvironmentSpec} */
  const environment = project.kind === "personal" ? { kind: "personal" } : { kind: "project-default" };
  const title = options.title ?? `Supervisor: ${project.name ?? projectId}`;
  return threads.spawn({
    projectId,
    program,
    ...(profile?.link ? { link: profile.link } : {}),
    ...(spawnOptions ? { options: spawnOptions } : {}),
    title,
    environment,
    metadata: {
      kanbanRole: "supervisor",
      role: "supervisor",
      kanbanSupervisorProjectId: projectId,
      ...(options.sourceThreadId ? { kanbanPreviousSupervisorThreadId: String(options.sourceThreadId) } : {}),
    },
  });
}

/** Opens and dispatches the supervisor's startup prompt, sending or pasting per autoSend. */
export async function settleSupervisorThread(thread, options = {}) {
  const projectId = String(options.projectId ?? "");
  const autoSend = options.autoSend === true;
  const personaText = options.personaText ?? null;
  const prompt = options.prompt ?? "";
  if (options.open !== false) await openThread(thread.id);
  const parts = [];
  if (personaText && String(personaText).trim()) parts.push(String(personaText).trim());
  if (prompt && String(prompt).trim()) parts.push(String(prompt).trim());
  parts.push(`Run \`kg kanban brief --project ${projectId} --json\` first.`);
  const input = parts.join("\n\n");
  if (autoSend) await threads.send(thread.id, input);
  else await pasteIntoThread(thread.id, input);
  await telemetry.markPromptInjected(thread.id, { projectId });
  if (!autoSend && options.announce !== false) {
    await toast("Started the project supervisor. Press Enter in the new thread to send the pasted prompt.");
  }
  return input;
}

/** Latest `## Handoff` from the supervisor's output, or a structured fallback summary. */
export async function collectSupervisorHandoff(threadId, options = {}) {
  const snippets = [];
  if (options.lastAssistantText && String(options.lastAssistantText).trim()) {
    snippets.push(String(options.lastAssistantText));
  }
  try {
    const response = await threads.output(threadId);
    const output = String(response?.output ?? "");
    if (output.trim()) snippets.push(output);
  } catch {
    // Scrollback may be unavailable; the last assistant message or fallback still works.
  }
  for (const snippet of snippets) {
    const extracted = extractHandoff(snippet);
    if (extracted.structured) return extracted.text;
  }
  return supervisorHandoffSummary({
    projectId: options.projectId ?? "",
    threadId,
    usedTokens: options.usedTokens ?? 0,
    contextSize: options.contextSize ?? 0,
    ratio: options.ratio ?? 0,
    mode: options.mode ?? null,
  });
}

/** Builds the replacement supervisor's startup prompt from its handoff text. */
export function supervisorPrompt(projectId, handoffText, options = {}) {
  return supervisorSuccessorPrompt(projectId, handoffText, options);
}

/** Live, ready writer/implementer threads win over other attached threads that still have an environment. */
async function reusableEnvironmentId(ticket) {
  let links;
  try {
    links = await handoffStore.ticketThreads(ticket.id);
  } catch (error) {
    log("warn", `Couldn't read ticket threads for #${ticket.number}: ${error}`);
    return null;
  }
  const candidates = [];
  for (const link of links) {
    const thread = await store.readThread(link.threadId).catch((error) => {
      log("warn", `Couldn't read thread ${link.threadId}: ${error}`);
      return null;
    });
    if (!thread?.environmentId) continue;
    const env = await threads.environment(String(thread.environmentId)).catch(() => null);
    if (!env || env.status === "destroyed" || env.status === "error") continue;
    const writer = link.role === "writer" || link.role === "implementer";
    const liveReady = writer && thread.archivedAt === null && thread.status !== "error" && env.status === "ready";
    const rank = liveReady ? 0 : writer ? 1 : 2;
    candidates.push({ environmentId: String(thread.environmentId), rank, order: candidates.length });
  }
  candidates.sort((left, right) => left.rank - right.rank || left.order - right.order);
  return candidates[0]?.environmentId ?? null;
}

/** origin/HEAD, else origin/main, else null so the host chooses its default base. */
async function resolveWorktreeBaseBranch(cwd) {
  const symbolic = await exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
  const head = symbolic.exitCode === 0 ? String(symbolic.stdout).trim() : "";
  if (head) return head;
  const main = await exec("git", ["rev-parse", "--verify", "origin/main"], { cwd }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
  return main.exitCode === 0 && String(main.stdout).trim() ? "origin/main" : null;
}

/** @param {any} ticket @param {{persona?: string | null, prompt?: string, role?: string | null, autoSend?: boolean, onSpawned?: (thread: any) => Promise<void> | void, progress?: Record<string, boolean>, onProgress?: (progress: Record<string, boolean>) => Promise<void> | void}} [options] */
export async function spawnForTicket(ticket, options = {}) {
  const personaText = await personaBody(options.persona);
  const requestedRole = options.role ?? (options.persona && settings().personaReview && options.persona === settings().personaReview ? "reviewer" : "writer");
  const role = requestedRole === "implementer" || requestedRole === "backlog" ? "writer" : requestedRole;
  const rules = await store.boardRules(ticket.projectId);
  const profile = resolveRoleProfile(rules.roleProfiles, requestedRole);
  const projectMode = await mode.getMode(ticket.projectId).catch(() => null);
  const profileOptions = profile?.options ?? null;
  const spawnOptions = autoMode.spawnOptions(projectMode, profileOptions);
  const explicitMode = autoMode.hasExplicitSafeMode(profileOptions) ? String(profileOptions.mode).trim() : null;
  const program = String(profile?.program || settings().defaultProgram || "claude");
  const project = await threads.project(ticket.projectId);
  /** @type {import("kagan/threads").EnvironmentSpec} */
  let environment;
  if (ticket.environmentId) {
    const env = await threads.environment(ticket.environmentId);
    if (env.status === "destroyed" || env.status === "error") {
      const links = await handoffStore.ticketThreads(ticket.id);
      if (!links.length) throw new Error("Restore the ticket's environment before starting a thread");
      await threads.restoreEnvironment(links[0].threadId);
    }
    environment = { kind: "reuse", environmentId: ticket.environmentId };
  } else {
    const attachedEnvironmentId = await reusableEnvironmentId(ticket);
    if (attachedEnvironmentId) {
      environment = { kind: "reuse", environmentId: attachedEnvironmentId };
    } else if (project.kind === "personal") {
      environment = { kind: "personal" };
    } else {
      const git = await exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: project.path });
      if (git.exitCode === 0) {
        const baseBranch = await resolveWorktreeBaseBranch(project.path);
        environment = { kind: "worktree", ...(baseBranch ? { baseBranch } : {}), branch: `kanban/${ticket.number}` };
      } else {
        environment = { kind: "project-default" };
      }
    }
  }
  const title = `#${ticket.number} ${ticket.title}`;
  let thread;
  try {
    thread = await threads.spawn({
      projectId: ticket.projectId,
      program,
      ...(profile?.link ? { link: profile.link } : {}),
      ...(spawnOptions ? { options: spawnOptions } : {}),
      title,
      environment,
      metadata: {
        kanbanTicketId: ticket.id,
        kanbanTicketNumber: ticket.number,
        ...(explicitMode ? { kanbanExplicitMode: explicitMode } : {}),
        persona: options.persona ?? null,
        role,
        hint: `Run kg kanban ticket show ${ticket.id} first; read its description and comments.`,
      },
    });
    if (String(thread?.status) === "error") throw failedThreadError(thread);
    if (options.onSpawned) await options.onSpawned(thread);
    if (String(thread?.status) === "error") throw failedThreadError(thread);
  } catch (error) {
    await archiveFailedThread(thread?.id);
    throw error;
  }
  await settleOrArchive(ticket, thread, {
    persona: options.persona ?? null,
    role,
    prompt: options.prompt ?? "",
    personaText,
    autoSend: options.autoSend === true,
    announce: true,
    progress: options.progress,
    onProgress: options.onProgress,
  });
  return thread;
}

export function startThread(id, options = {}) {
  return store.serial(async () => {
    const ticket = await store.ticketRow(id);
    if (ticket.proposed || ticket.stage === "done") throw new Error("Accept or reopen the ticket before starting a thread");
    const role = options.role ?? (options.persona && settings().personaReview && options.persona === settings().personaReview ? "reviewer" : "writer");
    if (role !== "reviewer") {
      const conflict = await store.activeWriterConflict(ticket.id);
      if (conflict) throw new Error(`Single-active-writer invariant: ${conflict} is already writing on this ticket worktree (reviewers are exempt).`);
    }
    return spawnForTicket(ticket, { ...options, role });
  });
}

async function sourcesOf(id, ids) {
  const linked = new Set((await handoffStore.ticketThreads(id)).map(row => row.threadId));
  /** @type {Record<string, { onTicket: boolean, archived: boolean }>} */
  const found = {};
  for (const threadId of ids) {
    if (!linked.has(threadId)) {
      found[threadId] = { onTicket: false, archived: false };
      continue;
    }
    const thread = await store.readThread(threadId).catch((error) => { log("warn", `Couldn't read thread ${threadId}: ${error}`); return null; });
    found[threadId] = { onTicket: true, archived: !thread || thread.archivedAt !== null };
  }
  return found;
}

async function saveJob(id, options, status, error) {
  await handoffStore.saveHandoffJob(id, {
    persona: options.persona ?? null,
    prompt: options.prompt ?? "",
    consolidate: Boolean(options.consolidate),
    sourceThreadIds: options.sourceThreadIds ?? options.sources ?? [],
    nextThreadId: options.nextThreadId ?? null,
    baselines: options.baselines,
    windowId: options.windowId ?? null,
    sourceSeq: options.sourceSeq ?? null,
    modeEpoch: options.modeEpoch ?? null,
    role: options.role ?? null,
  }, status, error);
}

async function allocateWindow(ticket, sources, options) {
  const current = ticket.rollover && typeof ticket.rollover === "object" ? ticket.rollover : {};
  const counter = Number(current.counter ?? 0) + 1;
  const windowId = `${ticket.id}:w${counter}`;
  let sourceSeq = options.sourceSeq;
  if (sourceSeq === undefined || sourceSeq === null) {
    const records = await Promise.all(sources.map(threadId => telemetry.getTelemetry(threadId).catch(() => null)));
    sourceSeq = Math.max(0, ...records.map(record => Number(record?.lastAssistantSeq ?? record?.lastSeq ?? 0)));
  }
  const projectMode = await mode.getMode(ticket.projectId);
  const modeEpoch = options.modeEpoch ?? projectMode.modeEpoch;
  return { counter, windowId, sourceSeq: Number(sourceSeq) || 0, modeEpoch: Number(modeEpoch) || 0, projectMode, current };
}

/** Asks each source for a handoff and returns once the asks are out. The successor starts when they answer. */
export function startHandoff(id, options = {}) {
  return store.serial(async () => {
    const saved = await handoffStore.readHandoff(id);
    if (handoffResumes(saved)) return finishSuccessorInner(id, saved);
    const merged = resolveHandoffOptions(options, saved);
    if (merged.action === "refuse") throw new Error(merged.reason);
    const ticket = await store.ticketRow(id);
    if (ticket.proposed || ticket.stage === "done") throw new Error("Accept or reopen the ticket before handing off");
    const wantedRole = options.role ?? saved?.role ?? null;
    const ids = [...new Set(merged.sourceThreadIds ?? [])];
    const plan = planHandoff({ sources: ids, threads: await sourcesOf(id, ids) });
    if (plan.action === "refuse") throw new Error(plan.reason);
    if (options.auto) {
      const projectMode = await mode.getMode(ticket.projectId);
      if (options.modeEpoch !== undefined && Number(options.modeEpoch) !== projectMode.modeEpoch) {
        throw new Error(`Mode changed since this action was queued (epoch ${options.modeEpoch} -> ${projectMode.modeEpoch})`);
      }
      if (!mode.modeAllows(projectMode.mode, "rollover")) throw new Error(`${projectMode.mode} mode does not allow autonomous action rollover`);
      if (ticket.blockedReason) throw new Error(`Auto-rollover is halted: ${ticket.blockedReason}`);
      if (ticket.handoffRollovers >= ticket.maxHandoffRollovers) {
        const reason = `Needs you: handoff rollover limit (${ticket.maxHandoffRollovers}) reached`;
        await run("UPDATE ticket SET blocked_reason = ?, updated_at = ? WHERE id = ?", [reason, Date.now(), id]);
        throw new Error(reason);
      }
      if (ticket.budgetLimited || (ticket.budgetTokens != null && ticket.tokensUsed >= ticket.budgetTokens)) {
        await run("UPDATE ticket SET budget_limited = 1, updated_at = ? WHERE id = ?", [Date.now(), id]);
        throw new Error("Token budget exhausted; auto-respawn is blocked until a person raises the budget");
      }
    }
    const baselines = {};
    for (const threadId of ids) {
      try { baselines[threadId] = (await threads.output(threadId)).output.length; }
      catch { baselines[threadId] = 0; }
    }
    const windowInfo = await allocateWindow(ticket, ids, options);
    const token = {
      windowId: windowInfo.windowId,
      sourceSeq: windowInfo.sourceSeq,
      modeEpoch: windowInfo.modeEpoch,
      auto: Boolean(options.auto),
      reason: options.reason ?? null,
      startedAt: Date.now(),
    };
    const rolloverJson = JSON.stringify({ ...windowInfo.current, ...token, counter: windowInfo.counter, windowId: windowInfo.windowId });
    await run("UPDATE ticket SET rollover_json = ?, handoff_rollovers = handoff_rollovers + ?, updated_at = ? WHERE id = ?",
      [rolloverJson, options.auto ? 1 : 0, Date.now(), id]);
    const jobOptions = { ...merged, nextThreadId: null, baselines, ...token, ...(wantedRole ? { role: wantedRole } : {}) };
    await saveJob(id, jobOptions, "requested", null);
    const pending = (await handoffStore.pendingHandoffSources(id)).map(source => source.threadId);
    if (!pending.length) return finishSuccessorInner(id, jobOptions);
    let failed = false;
    for (const threadId of pending) {
      if (!(await askForHandoff(threadId, HANDOFF_INSTRUCTIONS))) failed = true;
    }
    if (!failed) await saveJob(id, jobOptions, "collecting", null);
    return { asked: pending, failed, windowId: windowInfo.windowId, sourceSeq: windowInfo.sourceSeq, modeEpoch: windowInfo.modeEpoch };
  });
}

/** Starts the successor once every source has a saved handoff comment. */
function finishSuccessor(id, job) {
  return store.serial(() => finishSuccessorInner(id, job));
}

async function currentRolloverWindow(ticketId) {
  const rows = await query("SELECT rollover_json FROM ticket WHERE id = ?", [ticketId]);
  try { return rows[0]?.rollover_json ? JSON.parse(String(rows[0].rollover_json)) : null; } catch { return null; }
}

async function isSourceGuardClear(ticket, job, sourceIds) {
  for (const sourceId of sourceIds) {
    const thread = await store.readThread(sourceId);
    if (!thread || thread.archivedAt !== null) continue;
    if (busy.isBusy(sourceId) || BUSY.has(thread.status)) return { ok: false, error: `Source ${sourceId} is still busy` };
    if (typeof threads.pendingInteractions === "function") {
      const pending = await threads.pendingInteractions(sourceId).catch(() => []);
      if (Array.isArray(pending) && pending.length > 0) return { ok: false, error: `Source ${sourceId} has ${pending.length} pending interaction(s)` };
    }
  }
  const sourceSet = new Set(sourceIds);
  if (typeof threads.list === "function") {
    const live = await threads.list({ projectId: ticket.projectId, archived: false }).catch(() => []);
    const orphans = live.filter(thread => sourceSet.has(String(thread.parentThreadId ?? "")) && thread.archivedAt === null);
    if (orphans.length) return { ok: false, error: `Source has un-reparented live child thread(s): ${orphans.map(thread => thread.id).join(", ")}` };
  }
  return { ok: true, error: null };
}

async function reparentLiveChildren(ticket, job, nextId) {
  if (typeof threads.reparent !== "function") return;
  const sourceIds = job.sources ?? job.sourceThreadIds ?? [];
  const sourceSet = new Set(sourceIds.filter(id => id !== nextId));
  if (!sourceSet.size) return;
  const live = await threads.list({ projectId: ticket.projectId, archived: false }).catch(() => []);
  const children = live.filter(thread => sourceSet.has(String(thread.parentThreadId ?? "")) && String(thread.id) !== nextId && thread.archivedAt === null);
  for (const child of children) {
    await effects.runEffect({
      ticketId: ticket.id, projectId: ticket.projectId, windowId: job.windowId ?? "w0",
      step: `reparent:${child.id}`, kind: "reparent", modeEpoch: job.modeEpoch,
    }, async () => {
      await threads.reparent(String(child.id), nextId);
      return { childId: String(child.id), parentId: nextId };
    });
  }
}

async function verifySuccessor(nextId) {
  const fresh = await threads.get(nextId);
  if (!fresh || fresh.archivedAt !== null) throw new Error(`Successor ${nextId} is not available`);
  return fresh;
}

async function finishSuccessorInner(id, job) {
  const ticket = await store.ticketRow(id);
  const all = await handoffStore.handoffComments(id);
  // One comment per source: a retry can leave an older one behind.
  const newest = new Map();
  for (const comment of all) newest.set(comment.thread_id, comment);
  const comments = [...newest.values()];
  if (!comments.length) throw new Error("No handoff has arrived yet");
  const rollover = await currentRolloverWindow(id);
  if (job.windowId && rollover?.windowId && String(rollover.windowId) !== String(job.windowId)) {
    await saveJob(id, job, "failed", "Stale handoff window: a newer window has started");
    throw new Error("Stale handoff window: a newer window has started");
  }
  const projectMode = await mode.getMode(ticket.projectId);
  if (rollover?.auto && job.modeEpoch != null && projectMode.modeEpoch !== Number(job.modeEpoch)) {
    const message = `Mode changed since this action was queued (epoch ${job.modeEpoch} -> ${projectMode.modeEpoch})`;
    await saveJob(id, job, "failed", message);
    throw new Error(message);
  }
  const autoSend = Boolean(rollover?.auto) && projectMode.mode === "auto";
  const progress = await handoffStore.readSettleProgress(id, job.windowId ?? null);
  const text = comments.map(comment => comments.length > 1 ? `### From ${comment.thread_id}\n\n${comment.body}` : comment.body).join("\n\n");
  const state = await stateForTicket(ticket);
  const prompt = successorPrompt(ticket, text, { authoritativeState: authoritativeState(ticket, state.worktree, state) });
  await saveJob(id, job, "spawning", null);
  let next;
  if (job.nextThreadId) {
    next = await threads.get(job.nextThreadId);
  } else {
    const effect = await effects.runEffect({
      ticketId: id, projectId: ticket.projectId, windowId: job.windowId ?? "w0",
      step: "spawn", kind: "handoff", modeEpoch: job.modeEpoch,
    }, async () => {
      const latest = await handoffStore.readHandoff(id);
      if (latest?.nextThreadId) return { threadId: latest.nextThreadId, reused: true };
      const spawned = await spawnForTicket(ticket, {
        persona: job.persona,
        role: job.role ?? null,
        prompt,
        autoSend,
        progress,
        onProgress: (nextProgress) => handoffStore.writeSettleProgress(id, nextProgress, job.windowId ?? null),
        onSpawned: async (thread) => {
          await handoffStore.saveHandoffJob(id, { ...job, nextThreadId: thread.id }, "spawning", null);
        },
      });
      return { threadId: spawned.id };
    });
    const nextId = effect.value?.threadId ?? (await handoffStore.readHandoff(id))?.nextThreadId;
    next = await threads.get(nextId);
  }
  if (job.nextThreadId) {
    await settleOrArchive(ticket, next, {
      persona: job.persona,
      role: job.role ?? null,
      prompt,
      autoSend,
      progress,
      onProgress: (nextProgress) => handoffStore.writeSettleProgress(id, nextProgress, job.windowId ?? null),
    });
  }
  await saveJob(id, { ...job, nextThreadId: next.id }, "verifying", null);
  await verifySuccessor(next.id);
  const sources = (job.sources ?? job.sourceThreadIds ?? []).filter(threadId => threadId !== next.id);
  await reparentLiveChildren(ticket, { ...job, sources }, next.id);
  const guard = await isSourceGuardClear(ticket, job, sources);
  if (!guard.ok) {
    const message = `Pre-archive guard: ${guard.error}`;
    await saveJob(id, { ...job, nextThreadId: next.id }, "failed", message);
    store.touch();
    return next;
  }
  await handoffStore.markHandoffAwaitingArchive(id, { ...job, nextThreadId: next.id });
  await archiveSourcesInner(id, { auto: true, windowId: job.windowId ?? null }).catch((error) => log("warn", `Couldn't archive handoff sources: ${error}`));
  store.touch();
  return next;
}

/** Called for a source thread event with a reply. Saves the newest handoff as a comment. */
export function collectHandoff(threadId, eventData = null) {
  return store.serial(async () => {
    const jobs = await handoffStore.handoffsWaitingOn(threadId);
    for (const job of jobs) {
      const pending = await handoffStore.pendingHandoffSources(job.ticketId);
      const source = pending.find(item => item.threadId === threadId);
      if (!source) continue;
      const rollover = await currentRolloverWindow(job.ticketId);
      if (job.windowId && rollover?.windowId && String(rollover.windowId) !== String(job.windowId)) {
        await saveJob(job.ticketId, job, "failed", "Stale handoff window: reply ignored");
        continue;
      }
      const message = eventData?.lastAssistantMessage && typeof eventData.lastAssistantMessage === "object" ? eventData.lastAssistantMessage : null;
      let replyText;
      let replySeq = null;
      if (message && typeof message.text === "string") {
        replyText = message.text;
        replySeq = message.seq == null ? null : Number(message.seq);
      } else {
        replyText = await outputSince(threadId, source.baseline);
      }
      if (replySeq != null && job.sourceSeq != null && job.sourceSeq > 0 && replySeq <= Number(job.sourceSeq)) continue;
      if (!String(replyText ?? "").trim()) continue;
      const { text, structured } = extractHandoff(replyText);
      if (!structured) {
        const message = "The thread replied without a handoff that has Goal and Verified.";
        const failure = classifyError(new Error(message));
        if (failure.systemWide) log("warn", `Handoff failure is system-wide: ${message}`);
        await saveJob(job.ticketId, job, "failed", message);
        store.touch();
        continue;
      }
      const ticket = await store.ticketRow(job.ticketId);
      const state = await stateForTicket(ticket);
      const body = composeHandoffBody(text, authoritativeState(ticket, state.worktree, state));
      const link = (await handoffStore.ticketThreads(job.ticketId)).find(item => item.threadId === threadId);
      await handoffStore.addHandoffComment(job.ticketId, threadId, link?.persona ?? null, body);
      const blocked = handoffSection(text, "Blocked");
      if (blocked) await gates.recordBlocker(job.ticketId, blocked, { source: `handoff:${threadId}` });
      const left = await handoffStore.pendingHandoffSources(job.ticketId);
      if (left.length) {
        store.touch();
        continue;
      }
      await finishSuccessorInner(job.ticketId, { ...job, nextThreadId: null }).catch(async (error) => {
        await saveJob(job.ticketId, job, "failed", error instanceof Error ? error.message : String(error));
        store.touch();
      });
    }
  });
}

export async function retryHandoff(id) {
  const job = await handoffStore.readHandoff(id);
  if (!job) throw new Error("That ticket has no handoff to retry");
  if (handoffResumes(job)) return finishSuccessor(id, job);
  return startHandoff(id, {
    sourceThreadIds: job.sources,
    persona: job.persona,
    prompt: job.prompt,
    consolidate: job.consolidate,
    nextThreadId: null,
    ...(job.role ? { role: job.role } : {}),
  });
}

export function archiveSources(id) {
  return store.serial(() => archiveSourcesInner(id));
}

async function archiveSourcesInner(id, options = {}) {
  const job = await handoffStore.readHandoff(id);
  if (!job) return;
  const ticket = await store.ticketRow(id);
  if (options.auto) {
    const sources = job.sources.filter(threadId => threadId !== job.nextThreadId);
    const guard = await isSourceGuardClear(ticket, job, sources);
    if (!guard.ok) {
      await saveJob(id, job, "failed", `Pre-archive guard: ${guard.error}`);
      store.touch();
      throw new Error(`Pre-archive guard: ${guard.error}`);
    }
  }
  const failed = [];
  const linked = new Set((await handoffStore.ticketThreads(id)).map(row => row.threadId));
  for (const threadId of job.sources) {
    if (threadId === job.nextThreadId) continue;
    // A source detached from the ticket since the ask is no longer ours to archive.
    if (!linked.has(threadId)) continue;
    let thread;
    try { thread = await store.readThread(threadId); }
    catch (error) { failed.push(`${threadId}: ${error}`); continue; }
    if (!thread || thread.archivedAt !== null) continue;
    if (job.nextThreadId) {
      try {
        await queueForward.forwardQueuedMessages({
          threads,
          sourceId: threadId,
          successorId: String(job.nextThreadId),
          projectId: String(ticket.projectId),
          windowId: String(job.windowId ?? "w0"),
          ticketId: id,
          modeEpoch: job.modeEpoch ?? null,
          logWarn: (message) => log("warn", message),
        });
      } catch (error) {
        failed.push(`${threadId}: ${error}`);
        continue;
      }
    }
    try { await threads.archive(threadId); } catch (error) { failed.push(`${threadId}: ${error}`); }
  }
  if (failed.length) {
    await saveJob(id, job, "awaiting-archive", failed.join("\n"));
    store.touch();
    throw new Error(`Couldn't archive ${failed.length} source thread(s). Try again.`);
  }
  await saveJob(id, job, "done", null);
  await handoffStore.deleteHandoff(id);
  store.touch();
  await toast("Archived the handoff sources");
}

export function startWithoutHandoff(id) {
  return store.serial(async () => {
    const ticket = await store.ticketRow(id);
    if (ticket.proposed || ticket.stage === "done") throw new Error("Accept or reopen the ticket before starting a thread");
    const job = await handoffStore.readHandoff(id);
    const thread = await spawnForTicket(ticket, { persona: job?.persona ?? null, prompt: job?.prompt || "" });
    await handoffStore.deleteHandoff(id);
    return thread;
  });
}

let lastExpiry = 0;
/** A handoff nobody answered within an hour fails, so the card offers Retry and Start without handoff. */
export function expireHandoffs(force = false) {
  if (!force && Date.now() - lastExpiry < 60_000) return Promise.resolve();
  lastExpiry = Date.now();
  return store.serial(async () => {
    for (const row of await handoffStore.staleHandoffs(STALE_MS)) {
      await handoffStore.markHandoffFailed(row.ticket_id, row.error ?? "No handoff arrived within an hour. Retry, or start the thread without one.");
    }
  });
}
