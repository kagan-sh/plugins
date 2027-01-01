// @ts-check
import { daysInStage, looksLikeUserStory, USER_STORY_WARNING } from "./rules.js";
import { query } from "kagan/database";
import * as threads from "kagan/threads";
import { log } from "kagan/host";
import { backlogRank, descriptionPreview, handoffSources } from "./model.js";
import { boardRules, handoffRecord, readThread, ready, ticket, ticketRow } from "./store.js";
import { pruneFacts, ticketFacts } from "./ticket-facts.js";
import * as mode from "./mode.js";
import * as busy from "./busy.js";
import * as github from "./github.js";
import { ticketBranch } from "./worktree.js";
import { foldThreadChat, supervisorLiveState } from "./ui-model.js";

const THREAD_FIELDS = ["id", "projectId", "title", "status", "pinned", "lastReadAt", "latestAttentionAt", "updatedAt", "agent", "indicator", "indicatorLabel"];

function threadView(thread) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const field of THREAD_FIELDS) if (thread[field] !== undefined) out[field] = thread[field];
  out.busy = busy.isBusy(String(thread.id));
  return out;
}

function withBusy(thread) {
  return { ...thread, busy: busy.isBusy(String(thread.id)) };
}

function marks(count) {
  return count > 0 ? new Array(count).fill("?").join(", ") : "";
}

/** Live threads of the projects, in one list call each. A failed list fails the read: an empty one would say no thread needs you. */
async function liveThreads(projectIds) {
  const lists = await Promise.all(projectIds.map((projectId) => threads.list({ projectId, archived: false })));
  const byId = new Map();
  for (const list of lists) for (const thread of list) byId.set(String(thread.id), thread);
  return byId;
}

/** Linked threads missing from the live lists, read by id. A missing thread is gone; another failure is unknown. */
async function readLinked(ids) {
  const byId = new Map();
  const unknown = new Set();
  await Promise.all(ids.map(async (id) => {
    try {
      const thread = await readThread(id);
      if (thread) byId.set(id, thread);
    } catch (error) {
      log("warn", `Couldn't read thread ${id}: ${error}`);
      unknown.add(id);
    }
  }));
  return { byId, unknown };
}

/** A large board yields with a timer so no synchronous slice passes kagan's 50 ms limit. */
function yieldTimer() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function handoffOf(job, sources, compact = false) {
  if (!job) return null;
  let done = 0;
  for (const source of sources) if (source.comment_id != null) done += 1;
  const record = handoffRecord(job);
  if (compact) return { status: record.status, error: record.error, consolidate: record.consolidate, done, total: sources.length };
  return { ...record, done, total: sources.length };
}

/** @param {string[]} projectIds @param {{ compact?: boolean, links?: boolean }} [options] */
export async function board(projectIds, options = {}) {
  await ready();
  const unique = [...new Set(projectIds.filter(Boolean))];
  if (!unique.length) return { tickets: [], loose: [] };
  const [rows, repoRows] = await Promise.all([
    query(`SELECT * FROM ticket WHERE project_id IN (${marks(unique.length)})`, unique),
    query(`SELECT project_id, repo FROM linked_repo WHERE project_id IN (${marks(unique.length)}) ORDER BY repo`, unique),
  ]);
  /** @type {Map<string, string[]>} */
  const reposByProject = new Map();
  for (const row of repoRows) {
    const projectId = String(row.project_id);
    const list = reposByProject.get(projectId);
    if (list) list.push(String(row.repo));
    else reposByProject.set(projectId, [String(row.repo)]);
  }
  /** @type {Map<string, import("./github.js").ProjectPull[]>} */
  const pullsByProject = new Map();
  for (const projectId of unique) {
    const repos = reposByProject.get(projectId) ?? [];
    pullsByProject.set(projectId, github.getCachedProjectPulls(projectId, repos));
  }
  const ids = rows.map(row => String(row.id));
  const ticketMarks = marks(ids.length);
  const [links, handoffs, sourceRows, blocks] = ids.length
    ? await Promise.all([
      query(`SELECT * FROM ticket_thread WHERE ticket_id IN (${ticketMarks})`, ids),
      query(`SELECT * FROM handoff WHERE ticket_id IN (${ticketMarks})`, ids),
      query(`SELECT ticket_id, thread_id, comment_id FROM handoff_source WHERE ticket_id IN (${ticketMarks})`, ids),
      query(`SELECT blocked_id, blocker_id FROM ticket_block WHERE blocked_id IN (${ticketMarks})`, ids),
    ])
    : [[], [], [], []];
  const linkedIds = new Set(links.map((link) => String(link.thread_id)));
  pruneFacts(unique, new Set(ids));
  const threadById = await liveThreads(unique);
  const compact = Boolean(options.compact);
  const markedByDone = new Set(links.filter((link) => Number(link.archived_by_done) === 1).map((link) => String(link.thread_id)));
  const markedByTransition = new Set(links.filter((link) => Number(link.archived_by_transition) === 1).map((link) => String(link.thread_id)));
  const missing = [...linkedIds].filter((id) => !threadById.has(id) && !markedByTransition.has(id) && (compact ? !markedByDone.has(id) : true));
  let unknownIds = new Set();
  if (missing.length) {
    const loaded = await readLinked(missing);
    for (const [id, thread] of loaded.byId) threadById.set(id, thread);
    unknownIds = loaded.unknown;
  }
  await busy.seedMissing([...threadById.values()].filter((thread) => thread.archivedAt === null && thread.status === "active"));
  const linksByTicket = new Map();
  for (const link of links) {
    const key = String(link.ticket_id);
    const own = linksByTicket.get(key);
    if (own) own.push(link); else linksByTicket.set(key, [link]);
  }
  const handoffByTicket = new Map(handoffs.map((job) => [String(job.ticket_id), job]));
  const sourcesByTicket = new Map();
  for (const source of sourceRows) {
    const key = String(source.ticket_id);
    const own = sourcesByTicket.get(key);
    if (own) own.push(source); else sourcesByTicket.set(key, [source]);
  }
  const tickets = [];
  let sliceAt = Date.now();
  for (const row of rows) {
    if (tickets.length && Date.now() - sliceAt >= 12) {
      await yieldTimer();
      sliceAt = Date.now();
    }
    const t = ticket(row);
    const own = linksByTicket.get(t.id) ?? [];
    const live = [];
    const archivedByDone = [];
    const branchThreads = [];
    let updatedAt = t.updatedAt;
    for (const link of own) {
      const thread = threadById.get(String(link.thread_id));
      if (!thread || thread.visibility === "hidden") continue;
      branchThreads.push({ ...thread, _role: link.role });
      if (thread.archivedAt === null) {
        live.push(compact ? threadView(thread) : withBusy(thread));
        const at = Number(thread.updatedAt);
        if (at > updatedAt) updatedAt = at;
      } else if (Number(link.archived_by_done) === 1) {
        archivedByDone.push(compact ? threadView(thread) : withBusy(thread));
      }
    }
    const job = handoffByTicket.get(t.id);
    const threadsUnknown = own.some((link) => unknownIds.has(String(link.thread_id)));
    const facts = ticketFacts(row, { criteria: compact && !t.proposed, start: !t.proposed && t.stage === "backlog" });
    const projectPulls = pullsByProject.get(t.projectId) ?? [];
    const branch = projectPulls.length ? await ticketBranch(t, { threads: branchThreads }) : null;
    const matchedPr = github.matchTicketPull(t, projectPulls, branch);
    if (compact) {
      const archivedMarks = own
        .filter((link) => Number(link.archived_by_done) === 1 && !threadById.has(String(link.thread_id)))
        .map((link) => ({ id: String(link.thread_id) }));
      const item = {
        id: t.id, projectId: t.projectId, number: t.number, title: t.title, stage: t.stage,
        proposed: t.proposed, pendingStage: t.pendingStage, parentId: t.parentId, issue: t.issue,
        prNumber: t.prNumber, pr: matchedPr ? github.compactPull(matchedPr) : null,
        kind: t.kind, resolution: t.resolution, stageAt: t.stageAt, rank: t.rank, updatedAt, gates: t.gates, footprints: t.footprints,
        fixRounds: t.fixRounds, handoffRollovers: t.handoffRollovers, maxFixRounds: t.maxFixRounds, maxHandoffRollovers: t.maxHandoffRollovers,
        tokensUsed: t.tokensUsed, budgetTokens: t.budgetTokens, budgetLimited: t.budgetLimited, blockedReason: t.blockedReason,
        threads: live, archivedByDone: archivedMarks, threadsUnknown,
        handoff: handoffOf(job, sourcesByTicket.get(t.id) ?? [], true),
        acceptanceCriteria: facts.acceptanceCriteria,
        startProblem: facts.startProblem,
        preview: t.proposed ? descriptionPreview(t.description) : null,
        blockedBy: [], blocks: [],
      };
      if (options.links !== false) item.links = own.map((link) => ({ threadId: String(link.thread_id), persona: link.persona, role: link.role == null ? "writer" : String(link.role) }));
      tickets.push(item);
      continue;
    }
    const item = {
      ...t, threads: live, archivedByDone, threadsUnknown,
      pr: matchedPr ? github.detailPull(matchedPr) : null,
      links: own.map((link) => ({ threadId: String(link.thread_id), persona: link.persona, role: link.role == null ? "writer" : String(link.role) })),
      handoff: handoffOf(job, sourcesByTicket.get(t.id) ?? []),
      startProblem: facts.startProblem,
      updatedAt, blockedBy: [], blocks: [],
    };
    tickets.push(item);
  }
  if (tickets.length && Date.now() - sliceAt >= 12) {
    await yieldTimer();
    sliceAt = Date.now();
  }
  const ticketById = new Map(tickets.map((t) => [t.id, t]));
  const refOf = (id) => {
    const t = ticketById.get(String(id));
    if (!t) return null;
    return compact ? { id: t.id, number: t.number, stage: t.stage } : { id: t.id, number: t.number, title: t.title, stage: t.stage, projectId: t.projectId };
  };
  for (const block of blocks) {
    const blocked = ticketById.get(String(block.blocked_id));
    const blocker = refOf(block.blocker_id);
    const waiting = refOf(block.blocked_id);
    if (blocked && blocker) blocked.blockedBy.push(blocker);
    const blockerTicket = ticketById.get(String(block.blocker_id));
    if (blockerTicket && waiting) blockerTicket.blocks.push(waiting);
  }
  const wanted = new Set(unique);
  const loose = [];
  for (const thread of threadById.values()) {
    if (wanted.has(String(thread.projectId)) && thread.archivedAt === null && thread.visibility !== "hidden" && !linkedIds.has(String(thread.id))) {
      loose.push(compact ? threadView(thread) : withBusy(thread));
    }
  }
  return { tickets, loose };
}

/** @param {string} id */
export async function detail(id) {
  const own = await ticketRow(id);
  const [links, handoffs, sourceRows, blockRows, blockedRows, parentRow, childRows, rules, repoRows] = await Promise.all([
    query("SELECT thread_id, persona, role, archived_by_done, archived_by_transition FROM ticket_thread WHERE ticket_id = ?", [id]),
    query("SELECT * FROM handoff WHERE ticket_id = ?", [id]),
    query("SELECT thread_id, comment_id FROM handoff_source WHERE ticket_id = ?", [id]),
    query("SELECT t.id, t.number, t.title, t.stage FROM ticket_block b JOIN ticket t ON t.id = b.blocker_id WHERE b.blocked_id = ?", [id]),
    query("SELECT t.id, t.number, t.title, t.stage FROM ticket_block b JOIN ticket t ON t.id = b.blocked_id WHERE b.blocker_id = ?", [id]),
    own.parentId ? query("SELECT id, number, title, stage FROM ticket WHERE id = ?", [own.parentId]) : Promise.resolve([]),
    query("SELECT * FROM ticket WHERE parent_id = ? AND project_id = ? ORDER BY number", [id, own.projectId]),
    boardRules(own.projectId),
    query("SELECT repo FROM linked_repo WHERE project_id = ? ORDER BY repo", [own.projectId]),
  ]);
  const threadById = await liveThreads([own.projectId]);
  const markedByTransition = new Set(links.filter((link) => Number(link.archived_by_transition) === 1).map((link) => String(link.thread_id)));
  const missing = links.map((link) => String(link.thread_id)).filter((id) => !threadById.has(id) && !markedByTransition.has(id));
  let unknownIds = new Set();
  if (missing.length) {
    const loaded = await readLinked(missing);
    for (const [id, thread] of loaded.byId) threadById.set(id, thread);
    unknownIds = loaded.unknown;
  }
  await busy.seedMissing([...threadById.values()].filter((thread) => thread.archivedAt === null && thread.status === "active"));
  const live = [];
  const archivedByDone = [];
  const branchThreads = [];
  let updatedAt = own.updatedAt;
  for (const link of links) {
    const thread = threadById.get(String(link.thread_id));
    if (!thread || thread.visibility === "hidden") continue;
    branchThreads.push({ ...thread, _role: link.role });
    if (thread.archivedAt === null) {
      live.push(withBusy(thread));
      if (Number(thread.updatedAt) > updatedAt) updatedAt = Number(thread.updatedAt);
    } else if (Number(link.archived_by_done) === 1) archivedByDone.push(withBusy(thread));
  }
  const childIds = childRows.map((row) => String(row.id));
  const childBlocks = childIds.length
    ? await query(`SELECT b.blocked_id, t.id AS blocker_id, t.stage FROM ticket_block b JOIN ticket t ON t.id = b.blocker_id WHERE b.blocked_id IN (${marks(childIds.length)})`, childIds)
    : [];
  const childById = new Map(childRows.map((row) => [String(row.id), ticket(row)]));
  for (const block of childBlocks) {
    const child = childById.get(String(block.blocked_id));
    if (child) child.blockedBy = [...(child.blockedBy ?? []), { id: String(block.blocker_id), stage: String(block.stage) }];
  }
  const subTickets = childRows.map((row) => childById.get(String(row.id)));
  const [comments, stageHistory, backlogRows, wipRows] = await Promise.all([
    query("SELECT * FROM comment WHERE ticket_id = ? ORDER BY created_at, id", [id]),
    query("SELECT stage, resolution, at FROM stage_history WHERE ticket_id = ? ORDER BY at, id", [id]),
    own.stage === "backlog"
      ? query("SELECT id, project_id, stage, proposed, rank, number FROM ticket WHERE project_id = ? AND stage = 'backlog'", [own.projectId])
      : Promise.resolve([]),
    rules.wipLimit !== null
      ? query("SELECT COUNT(*) AS n FROM ticket WHERE project_id = ? AND stage = 'in-progress'", [own.projectId])
      : Promise.resolve([]),
  ]);
  const found = {
    ...own, threads: live, archivedByDone,
    threadsUnknown: links.some((link) => unknownIds.has(String(link.thread_id))),
    links: links.map((link) => ({ threadId: String(link.thread_id), persona: link.persona, role: link.role == null ? "writer" : String(link.role) })),
    handoff: handoffOf(handoffs[0], sourceRows),
    updatedAt,
    blockedBy: blockRows.map((row) => ({ id: String(row.id), number: Number(row.number), title: String(row.title), stage: String(row.stage) })),
    blocks: blockedRows.map((row) => ({ id: String(row.id), number: Number(row.number), title: String(row.title), stage: String(row.stage) })),
  };
  const parent = parentRow[0] ?? null;
  const days = found.stage === "in-progress" || found.stage === "review" ? daysInStage(found.stageAt) : null;
  const facts = ticketFacts(own, { criteria: true, start: found.stage === "backlog" });
  const repos = repoRows.map((row) => String(row.repo));
  const pulls = github.getCachedProjectPulls(own.projectId, repos);
  const branch = pulls.length ? await ticketBranch(own, { threads: branchThreads }) : null;
  const matchedPr = pulls.length ? github.matchTicketPull(own, pulls, branch) : null;
  return {
    ...found,
    pr: matchedPr ? github.detailPull(matchedPr) : null,
    comments: comments.map(row => ({
      id: String(row.id), body: String(row.body), threadId: row.thread_id == null ? null : String(row.thread_id),
      persona: row.persona == null ? null : String(row.persona), githubLogin: row.github_login == null ? null : String(row.github_login),
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    })),
    subTickets,
    parent: parent ? { id: String(parent.id), number: Number(parent.number), title: String(parent.title), stage: String(parent.stage) } : null,
    acceptanceCriteria: facts.acceptanceCriteria,
    startProblem: facts.startProblem,
    daysInStage: days,
    ageWarnDays: rules.ageWarnDays,
    titleWarning: looksLikeUserStory(found.title) ? USER_STORY_WARNING : null,
    wip: rules.wipLimit !== null ? { count: Number(wipRows[0]?.n ?? 0), limit: rules.wipLimit } : null,
    backlogRank: own.stage === "backlog"
      ? backlogRank(backlogRows.map((row) => ({ id: String(row.id), projectId: String(row.project_id), stage: String(row.stage), proposed: Boolean(row.proposed), rank: row.rank == null ? null : Number(row.rank), number: Number(row.number) })), id)
      : null,
    stageHistory: stageHistory.map(row => ({ stage: String(row.stage), resolution: String(row.resolution), at: Number(row.at) })),
    handoffSources: handoffSources(found),
  };
}

/** Empty orchestrator state for boards with no project selected yet. */
export function emptyOrchestrator(projectId = null) {
  return {
    projectId,
    mode: "manual",
    modeEpoch: 0,
    supervisorThreadId: null,
    supervisorState: "stopped",
    supervisor: null,
    threads: [],
    messages: [],
    items: [],
    error: "",
  };
}

/**
 * Project orchestrator view: mode, attached supervisor thread, candidate project threads and recent chat.
 * Candidate threads come from the visible board data so reading this adds no extra host list call.
 * @param {string | null} projectId
 * @param {{ tickets?: any[], loose?: any[] }} [data]
 */
export async function orchestrator(projectId, data = {}) {
  if (!projectId) return emptyOrchestrator(null);
  await ready();
  const current = await mode.getMode(projectId);
  const byId = new Map();
  /** @type {Array<{ id: string, title: string, status: string }>} */
  const candidates = [];
  const add = (thread) => {
    if (!thread) return;
    const id = String(thread.id ?? "");
    if (!id || byId.has(id)) return;
    if (thread.projectId && String(thread.projectId) !== String(projectId)) return;
    byId.set(id, thread);
    candidates.push({ id, title: String(thread.title ?? id), status: String(thread.status ?? "") });
  };
  for (const thread of data?.loose ?? []) add(thread);
  for (const item of data?.tickets ?? []) for (const thread of item.threads ?? []) add(thread);
  const result = {
    ...emptyOrchestrator(projectId),
    mode: current.mode,
    modeEpoch: current.modeEpoch,
    supervisorThreadId: current.supervisorThreadId,
    threads: candidates,
  };
  if (!current.supervisorThreadId) return result;
  try {
    const thread = await threads.get(current.supervisorThreadId);
    const state = supervisorLiveState(thread, busy.isBusy(current.supervisorThreadId));
    result.supervisor = {
      id: String(thread.id),
      title: String(thread.title ?? thread.id),
      status: String(thread.status ?? ""),
      state,
      agent: thread.agent ?? null,
      updatedAt: Number(thread.updatedAt ?? 0),
    };
    result.supervisorState = state;
    const events = await threads.events(current.supervisorThreadId, { limit: 160, order: "desc" }).catch(() => []);
    result.items = foldThreadChat(events, 40);
    result.messages = result.items.filter((item) => item.kind === "message").slice(-20);
    if (!candidates.some((item) => item.id === String(thread.id))) {
      candidates.unshift({ id: String(thread.id), title: result.supervisor.title, status: result.supervisor.status });
    }
  } catch (error) {
    result.error = `Couldn't read the orchestrator thread: ${error instanceof Error ? error.message : String(error)}`;
  }
  return result;
}

