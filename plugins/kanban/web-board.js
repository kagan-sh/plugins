// @ts-check
// Plugin side of the board page: snapshots, actions and pushes. Nothing polls: the page requests
// state once and hears changes pushed from store or context updates.
import * as host from "kagan/host";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import * as boardData from "./board-data.js";
import * as github from "./github.js";
import * as handoff from "./handoff.js";
import * as mode from "./mode.js";
import * as autoMode from "./auto-mode.js";
import * as gates from "./gates.js";
import { onTransition } from "./ticket-changes.js";
import { briefingOf } from "./briefing.js";
import { listPersonas, stagePersona } from "./personas.js";
import { moveWarning } from "./model.js";
import { errorText, panelController } from "./web-panel.js";

const BOARD_PANEL = "board";

const board = {
  initialized: false,
  attached: false,
  initPromise: null,
  busy: false,
  error: "",
  note: "",
  projects: [],
  projectId: null,
  shown: new Set(),
  looseOpen: false,
  data: { tickets: [], loose: [] },
  rules: {},
  gates: {},
  orchestrator: boardData.emptyOrchestrator(null),
  repos: [],
  ticketId: null,
  ticket: null,
  extrasKey: null,
  extrasTicketId: null,
  extrasLoading: false,
  extrasToken: 0,
  briefing: null,
  seenAt: 0,
  pulls: [],
  pullsError: null,
  ticketRepos: [],
  changes: [],
  reviewsWanted: false,
  reviewsKey: null,
  reviewsLoading: false,
  reviewsToken: 0,
  personas: [],
  prepared: null,
  preparedNonce: 0,
  requestedMove: null,
  requestedStart: null,
  lastMoveRequest: null,
  lastStartRequest: null,
  requestNonce: 0,
  transitions: new Map(),
  transitionTimers: new Map(),
  rev: 0,
};

const PASSED_TRANSITION_MS = 2000;

function boardSnapshot() {
  board.rev += 1;
  prunePassedTransitions();
  return {
    rev: board.rev,
    busy: board.busy,
    error: board.error,
    note: board.note,
    projects: board.projects.map((project) => ({ id: project.id, name: project.name })),
    projectId: board.projectId,
    shown: [...board.shown],
    looseOpen: board.looseOpen,
    data: board.data,
    rules: board.rules,
    gates: board.gates,
    transitions: Object.fromEntries(board.transitions),
    orchestrator: board.orchestrator,
    repos: board.repos,
    ticketId: board.ticketId,
    ticket: board.ticket,
    briefing: board.briefing,
    seenAt: board.seenAt,
    pulls: board.pulls,
    pullsError: board.pullsError,
    ticketRepos: board.ticketRepos,
    changes: board.changes,
    reviewsLoading: board.reviewsLoading,
    prepared: board.prepared,
    requestedMove: board.requestedMove,
    requestedStart: board.requestedStart,
  };
}


const panel = panelController({
  panel: BOARD_PANEL,
  state: board,
  snapshot: boardSnapshot,
  refresh: refreshBoard,
  before: () => { board.note = ""; },
});
const { send, schedulePush: scheduleBoardPush, scheduleRefresh: scheduleBoardRefresh, refreshNow: refreshBoardNow, act, actBackground, clearError, dismissError } = panel;

/** @param {any} check */
function normalizeTransitionCheck(check) {
  const raw = String(check?.status ?? "");
  const status = raw === "fail" || raw === "failed" ? "fail"
    : raw === "pass" || raw === "passed" ? "pass"
      : raw === "running" || raw === "started" ? "running"
        : "pending";
  const duration = Number(check?.durationMs);
  return {
    gate: String(check?.gate ?? check?.type ?? ""),
    status,
    detail: check?.detail == null ? null : String(check.detail),
    durationMs: Number.isFinite(duration) && check?.durationMs != null ? Math.max(0, duration) : null,
  };
}

function clearBoardTransition(ticketId) {
  const timer = board.transitionTimers.get(ticketId);
  if (timer != null) {
    if (typeof clearTimeout === "function") clearTimeout(timer);
    board.transitionTimers.delete(ticketId);
  }
  return board.transitions.delete(ticketId);
}

function prunePassedTransitions() {
  const now = Date.now();
  for (const [ticketId, entry] of [...board.transitions]) {
    if (entry.stage === "passed" && now - Number(entry.updatedAt ?? 0) >= PASSED_TRANSITION_MS) clearBoardTransition(ticketId);
  }
}

/** @param {any} event */
function recordTransition(event) {
  if (!board.initialized || !board.attached || !event || !event.ticketId) return;
  const ticketId = String(event.ticketId);
  const previousTimer = board.transitionTimers.get(ticketId);
  if (previousTimer != null) {
    if (typeof clearTimeout === "function") clearTimeout(previousTimer);
    board.transitionTimers.delete(ticketId);
  }
  const stage = event.stage === "passed" ? "passed" : event.stage === "blocked" ? "blocked" : "running";
  const updatedAt = Number(event.updatedAt ?? Date.now());
  const entry = {
    ticketId,
    projectId: event.projectId ? String(event.projectId) : null,
    from: String(event.from ?? ""),
    to: String(event.to ?? ""),
    actor: String(event.actor ?? "you"),
    stage,
    checks: Array.isArray(event.checks) ? event.checks.map(normalizeTransitionCheck) : [],
    error: String(event.error ?? ""),
    startedAt: Number(event.startedAt ?? updatedAt),
    updatedAt,
  };
  board.transitions.set(ticketId, entry);
  if (stage === "passed" && typeof setTimeout === "function") {
    const timer = setTimeout(() => {
      if (board.transitions.get(ticketId)?.updatedAt !== updatedAt) return;
      board.transitionTimers.delete(ticketId);
      if (board.transitions.delete(ticketId)) scheduleBoardPush();
    }, PASSED_TRANSITION_MS);
    const handle = /** @type {any} */ (timer);
    if (handle && typeof handle.unref === "function") handle.unref();
    board.transitionTimers.set(ticketId, timer);
  }
  if (stage === "passed") scheduleBoardRefresh();
  else scheduleBoardPush();
}

onTransition(recordTransition);

function rememberBoard() {
  return store.kvSet("board", JSON.stringify({
    projectId: board.projectId,
    looseOpen: board.looseOpen,
    shown: [...board.shown],
  }));
}

function clearTicketExtras() {
  board.ticket = null;
  board.extrasKey = null;
  board.extrasTicketId = null;
  board.extrasToken += 1;
  board.reviewsToken += 1;
  board.reviewsKey = null;
  board.reviewsWanted = false;
  board.reviewsLoading = false;
  board.briefing = null;
  board.seenAt = 0;
  board.pulls = [];
  board.pullsError = null;
  board.ticketRepos = [];
  board.changes = [];
}

async function loadBriefing(ticket) {
  const key = `seen:${ticket.id}`;
  const since = Number(await store.kvGet(key)) || 0;
  if (!since) {
    await store.kvSet(key, String(Date.now()));
    return { briefing: null, seenAt: 0 };
  }
  const comments = (ticket.comments ?? []).filter((comment) => Number(comment.createdAt) > since)
    .map((comment) => ({ body: String(comment.body), createdAt: Number(comment.createdAt), persona: comment.persona ?? null }));
  const changed = ticket.threads
    .filter((thread) => Number(thread.updatedAt) > since || thread.status === "error")
    .slice(0, 6);
  const foundLists = await Promise.all(changed.map((thread) => threads.events(thread.id, { limit: 24, order: "desc" }).catch(() => [])));
  const events = [];
  for (const found of foundLists) {
    for (const event of found) {
      const data = /** @type {any} */ (event.data ?? {});
      if (data.role === "user" && typeof data.text === "string" && Number(event.at) > since) {
        events.push({ text: data.text, at: Number(event.at), role: "user" });
      }
    }
  }
  const briefing = briefingOf({
    comments,
    events,
    threads: ticket.threads.filter((thread) => (thread.lastReadAt ?? 0) < thread.latestAttentionAt || thread.status === "error")
      .map((thread) => ({ id: thread.id, title: thread.title, attention: thread.status === "error" ? "error" : "unread", at: thread.updatedAt })),
  });
  return { briefing, seenAt: since };
}

function startBriefing(ticket, key) {
  if (board.extrasKey === key) return;
  board.extrasKey = key;
  if (board.extrasTicketId !== ticket.id) {
    board.extrasTicketId = ticket.id;
    board.briefing = null;
    board.seenAt = 0;
  }
  const token = ++board.extrasToken;
  board.extrasLoading = true;
  void loadBriefing(ticket).then((extras) => {
    if (token !== board.extrasToken || board.ticket?.id !== ticket.id) return;
    board.briefing = extras.briefing;
    board.seenAt = extras.seenAt;
    board.extrasLoading = false;
    scheduleBoardPush();
  }, (error) => {
    if (token !== board.extrasToken) return;
    board.extrasLoading = false;
    host.log("warn", `Couldn't load the ticket briefing: ${error}`);
    scheduleBoardPush();
  });
}

async function loadReviews(ticket) {
  const pulse = host.settings().showPullRequests === false
    ? { pulls: [], error: null }
    : await github.pullRequests(ticket).catch((error) => ({ pulls: [], error: errorText(error) }));
  const ticketRepos = await store.listRepos(ticket.projectId);
  const changedLists = await Promise.all(ticket.threads.map((thread) => threads.changes(thread.id, "branch").catch(() => null)));
  const changes = [];
  ticket.threads.forEach((thread, index) => {
    const changed = changedLists[index];
    if (changed?.repository) changes.push({ threadId: thread.id, title: thread.title, added: changed.added, removed: changed.removed, base: changed.base });
  });
  return { pulls: pulse.pulls, pullsError: pulse.error, ticketRepos, changes };
}

function startReviews(ticket, key) {
  if (board.reviewsKey === key) return;
  board.reviewsKey = key;
  board.reviewsLoading = true;
  const token = ++board.reviewsToken;
  void loadReviews(ticket).then((reviews) => {
    if (token !== board.reviewsToken || board.ticket?.id !== ticket.id) return;
    board.pulls = reviews.pulls;
    board.pullsError = reviews.pullsError;
    board.ticketRepos = reviews.ticketRepos;
    board.changes = reviews.changes;
    board.reviewsLoading = false;
    scheduleBoardPush();
  }, (error) => {
    if (token !== board.reviewsToken) return;
    board.reviewsLoading = false;
    board.pullsError = errorText(error);
    host.log("warn", `Couldn't load ticket reviews: ${error}`);
    scheduleBoardPush();
  });
}

async function refreshBoard() {
  try {
    const projects = await threads.projects();
    if (!projects.some((project) => project.id === board.projectId)) board.projectId = projects[0]?.id ?? null;
    board.projects = projects;
    const visible = [...new Set([board.projectId, ...board.shown].filter(Boolean))];
    const ids = visible.length ? visible : projects.slice(0, 1).map((project) => project.id);
    const [data, repos, rules, gateConfigs] = await Promise.all([
      boardData.board(ids, { compact: true, links: false }),
      board.projectId ? store.listRepos(board.projectId) : Promise.resolve([]),
      Promise.all(ids.map(async (id) => [id, await store.boardRules(id)])),
      Promise.all(ids.map(async (id) => [id, await gates.getGates(id)])),
    ]);
    board.data = data;
    board.repos = repos;
    board.rules = Object.fromEntries(rules);
    board.gates = Object.fromEntries(gateConfigs);
    board.orchestrator = await boardData.orchestrator(board.projectId, data);
    board.error = "";
  } catch (error) {
    board.error = errorText(error);
  }
  if (board.ticketId) {
    const previousId = board.ticket?.id ?? null;
    try {
      const ticket = await boardData.detail(board.ticketId);
      board.ticket = ticket;
      const key = `${ticket.id}:${ticket.updatedAt}`;
      if (previousId !== ticket.id) {
        board.reviewsKey = null;
        board.reviewsLoading = false;
        board.reviewsToken += 1;
        board.pulls = [];
        board.pullsError = null;
        board.ticketRepos = [];
        board.changes = [];
      }
      if (board.extrasKey !== key) startBriefing(ticket, key);
      if (board.reviewsWanted && board.reviewsKey !== key) startReviews(ticket, key);
    } catch (error) {
      board.error = `Couldn't read #${board.ticketId}: ${errorText(error)}`;
    }
  } else if (board.ticket || board.extrasKey || board.pulls.length || board.changes.length) {
    clearTicketExtras();
  }
  try {
    await handoff.expireHandoffs();
  } catch (error) {
    host.log("warn", `Couldn't expire handoffs: ${error}`);
  }
}

function applyContext(value) {
  const props = value && value.props && typeof value.props === "object" ? value.props : null;
  if (!props) return;
  if (props.projectId) board.projectId = String(props.projectId);
  if (Object.hasOwn(props, "ticketId")) {
    const next = props.ticketId ? String(props.ticketId) : null;
    board.ticketId = next;
    if (board.ticket && board.ticket.id !== next) board.ticket = null;
  }
  const moveKey = props.move ? `${props.ticketId}:${props.move}:${props.moveAt ?? ""}` : null;
  if (moveKey !== board.lastMoveRequest) {
    board.lastMoveRequest = moveKey;
    board.requestedMove = props.move
      ? { stage: String(props.move), ticketId: props.ticketId ? String(props.ticketId) : null, nonce: ++board.requestNonce }
      : null;
  }
  const startKey = props.start ? `${props.ticketId}:${props.startAt ?? ""}` : null;
  if (startKey !== board.lastStartRequest) {
    board.lastStartRequest = startKey;
    board.requestedStart = props.start
      ? { ticketId: props.ticketId ? String(props.ticketId) : null, nonce: ++board.requestNonce }
      : null;
  }
}

async function ensureBoardInit() {
  if (board.initPromise) return board.initPromise;
  board.initPromise = (async () => {
    board.projectId = host.context().projectId ?? null;
    const saved = await store.kvJson("board", {});
    if (!board.projectId && typeof saved.projectId === "string") board.projectId = saved.projectId;
    board.looseOpen = Boolean(saved.looseOpen);
    if (Array.isArray(saved.shown)) board.shown = new Set(saved.shown.filter((id) => typeof id === "string"));
    applyContext(host.context());
    await refreshBoard();
    board.initialized = true;
  })().catch((error) => {
    board.initPromise = null;
    throw error;
  });
  return board.initPromise;
}

async function boardOnContext(value) {
  applyContext(value);
  if (!board.initialized || !board.attached) return;
  await refreshBoardNow(false);
  scheduleBoardPush();
}


/** @param {any} payload */
async function prepareBoard(payload) {
  const form = String(payload.form ?? "");
  const ticketId = payload.ticketId ? String(payload.ticketId) : null;
  let personaError = "";
  return act(async () => {
    if (ticketId) {
      if (board.ticketId !== ticketId) {
        board.ticketId = ticketId;
        board.ticket = null;
      }
    }
    let personas = [];
    try {
      personas = await listPersonas();
    } catch (error) {
      personaError = errorText(error);
    }
    const ticket = board.ticket && board.ticket.id === ticketId ? board.ticket : board.data.tickets.find((item) => item.id === ticketId);
    const stage = payload.personaStage ? String(payload.personaStage) : ticket?.stage ?? board.ticket?.stage ?? "backlog";
    const persona = stagePersona(stage, personas);
    board.personas = personas;
    board.preparedNonce += 1;
    board.prepared = { nonce: board.preparedNonce, form, personas, persona };
    if (personaError) throw new Error(personaError);
  });
}

function threadRecord(id) {
  for (const ticket of board.data.tickets) {
    const thread = ticket.threads.find((item) => item.id === id);
    if (thread) return thread;
  }
  return board.data.loose.find((thread) => thread.id === id) ?? null;
}

/** Like act, but an expected failure comes back inline instead of taking over the board error banner. */
async function actSoft(fn) {
  let failure = "";
  const result = await act(async () => {
    try {
      await fn();
    } catch (error) {
      failure = errorText(error);
    }
  });
  if (failure) return { ok: false, error: failure, state: result.state ?? boardSnapshot() };
  return result;
}

function currentProjectId(payload) {
  const id = String(payload.projectId ?? board.projectId ?? "");
  if (!id) throw new Error("Choose a project first");
  return id;
}

/** @param {any} message */
async function handleBoardAction(message) {
  const name = String(message.name ?? "");
  const payload = message.payload && typeof message.payload === "object" ? message.payload : {};
  board.attached = true;
  if (!board.initialized) await ensureBoardInit();
  switch (name) {
    case "retry":
      return act(async () => {});
    case "dismissError":
      dismissError();
      return { ok: true, state: boardSnapshot() };
    case "toast":
      try { await host.toast(String(payload.message ?? "")); } catch (error) { host.log("warn", `Couldn't show a toast: ${error}`); }
      return { ok: true, state: boardSnapshot() };
    case "consumeRequest": {
      if (payload.kind === "move" && board.requestedMove?.nonce === payload.nonce) board.requestedMove = null;
      if (payload.kind === "start" && board.requestedStart?.nonce === payload.nonce) board.requestedStart = null;
      return { ok: true, state: boardSnapshot() };
    }
    case "openThread":
      return act(() => host.openThread(String(payload.threadId)));
    case "openUrl":
      return act(() => host.openUrl(String(payload.url)));
    case "selectProject":
      return act(async () => {
        board.projectId = String(payload.projectId ?? "");
        await rememberBoard();
      });
    case "toggleShown":
      return act(async () => {
        const id = String(payload.projectId ?? "");
        if (!id) return;
        if (board.shown.has(id)) board.shown.delete(id);
        else board.shown.add(id);
        await rememberBoard();
      });
    case "setLoose":
      return act(async () => {
        board.looseOpen = Boolean(payload.open);
        board.ticketId = null;
        board.ticket = null;
        await rememberBoard();
      });
    case "openTicket":
      return act(async () => {
        const id = String(payload.ticketId ?? "");
        if (!id) throw new Error("Name a ticket");
        board.ticketId = id;
        board.ticket = null;
        board.extrasKey = null;
        board.reviewsKey = null;
        board.reviewsLoading = false;
        board.reviewsWanted = false;
      });
    case "closeTicket":
      return act(async () => {
        board.ticketId = null;
        clearTicketExtras();
      });
    case "loadReviews": {
      const id = String(payload.ticketId ?? board.ticketId ?? "");
      if (board.ticket && board.ticket.id === id) {
        board.reviewsWanted = true;
        const key = `${board.ticket.id}:${board.ticket.updatedAt}`;
        if (board.reviewsKey !== key) startReviews(board.ticket, key);
      }
      return { ok: true, state: boardSnapshot() };
    }
    case "prepare":
      return prepareBoard(payload);
    case "setMode":
      return actSoft(async () => {
        const projectId = currentProjectId(payload);
        const modeValue = String(payload.mode ?? "");
        if (!mode.MODES.includes(modeValue)) throw new Error("Mode must be manual, supervised, or auto");
        await mode.setMode(projectId, { mode: modeValue, reason: "Set from the board", actorThreadId: null });
      });
    case "attachSupervisor":
      return actSoft(async () => {
        const projectId = currentProjectId(payload);
        const threadId = payload.threadId ? String(payload.threadId) : null;
        if (threadId) {
          const thread = await threads.get(threadId);
          if (thread.projectId && String(thread.projectId) !== projectId) throw new Error("That thread belongs to another project");
        }
        await mode.setMode(projectId, {
          supervisorThreadId: threadId,
          reason: threadId ? "Orchestrator thread attached from the board" : "Orchestrator thread detached from the board",
          actorThreadId: null,
        });
      });
    case "startOrchestrator":
      return actSoft(async () => {
        const projectId = currentProjectId(payload);
        const program = String(host.settings().defaultProgram || "").trim();
        if (!program) throw new Error("Set a default program for new threads before starting an orchestrator");
        const project = await threads.project(projectId);
        /** @type {import("kagan/threads").EnvironmentSpec} */
        const environment = project.kind === "personal" ? { kind: "personal" } : { kind: "project-default" };
        const title = String(payload.title ?? "").trim() || "Project orchestrator";
        const thread = await threads.spawn({
          projectId,
          program,
          title,
          environment,
          metadata: {
            kanbanRole: "supervisor",
            kanbanOrchestrator: true,
            hint: "Run kg kanban brief --json for a project snapshot and watch the board.",
          },
        });
        await mode.setMode(projectId, {
          supervisorThreadId: thread.id,
          reason: "Orchestrator thread started from the board",
          actorThreadId: null,
        });
      });
    case "sendOrchestrator":
      return actSoft(async () => {
        const projectId = currentProjectId(payload);
        const current = await mode.getMode(projectId);
        const supervisorId = current.supervisorThreadId;
        if (!supervisorId) throw new Error("Attach or start an orchestrator thread first");
        const text = String(payload.message ?? "").trim();
        if (!text) throw new Error("Write a message first");
        if (text.length > 100000) throw new Error("Keep the message under 100,000 characters");
        await threads.send(supervisorId, text);
      });
    case "finishMove": {
      const id = String(payload.id ?? "");
      const wanted = String(payload.stage ?? "");
      const resolution = payload.resolution === "wont-do" ? "wont-do" : "done";
      /** @type {Array<{ gate: string, status: "pending" | "running" | "pass" | "fail", detail: string | null, durationMs: number | null }>} */
      let checks = [];
      /** @type {{ from: string, to: string } | null} */
      let transition = null;
      /** @type {{ blocked: boolean, problem: string | null } | null} */
      let blocked = null;
      const result = await act(async () => {
        try {
          const ticket = await store.ticketRow(id);
          if (ticket.stage !== wanted) transition = { from: ticket.stage, to: wanted };
          const moved = await store.moveTicket(id, wanted, resolution);
          const warning = moveWarning(moved);
          if (warning) board.note = warning;
        } catch (error) {
          const failure = /** @type {any} */ (error);
          if (failure && failure.code === "gate_blocked") {
            checks = Array.isArray(failure.checks) ? failure.checks : [];
            blocked = { blocked: true, problem: failure.message };
            if (!transition && failure.from && failure.to) transition = { from: String(failure.from), to: String(failure.to) };
            return;
          }
          throw error;
        } finally {
          gates.clearTransitionCache(id);
        }
      });
      const live = board.transitions.get(id);
      if (live) {
        checks = live.checks ?? checks;
        if (!transition && live.from && live.to) transition = { from: live.from, to: live.to };
        if (!blocked && live.stage === "blocked") blocked = { blocked: true, problem: live.error || "Blocked by gates" };
      }
      if (blocked) {
        return {
          ok: false,
          blocked: true,
          error: blocked.problem ?? "Blocked by gates",
          gates: checks,
          transition,
          state: result.state ?? boardSnapshot(),
        };
      }
      return { ...result, gates: checks, transition };
    }
    case "dismissTransition": {
      const ticketId = String(payload.ticketId ?? payload.id ?? "");
      if (ticketId) clearBoardTransition(ticketId);
      return { ok: true, state: boardSnapshot() };
    }
    case "rank":
      return act(() => store.rankTicket(String(payload.id), payload.place ?? {}));
    case "setParent":
      return act(() => store.setParent(String(payload.id), payload.parentId ? String(payload.parentId) : null));
    case "blockTicket":
      return act(() => store.blockTicket(String(payload.id), String(payload.blockerId)));
    case "unblockTicket":
      return act(() => store.unblockTicket(String(payload.id), String(payload.blockerId)));
    case "attach":
      return act(async () => {
        const ticketId = String(payload.ticketId);
        const threadId = String(payload.threadId);
        await store.attach(ticketId, threadId);
        const ticket = await store.ticketRow(ticketId).catch(() => null);
        await autoMode.applyForThread(threadId, { projectId: ticket?.projectId ?? board.projectId });
      });
    case "detachThread":
      return act(() => store.detach(String(payload.threadId)));
    case "createTicket":
      return act(() => store.createTicket({ projectId: String(payload.projectId ?? board.projectId), title: String(payload.title ?? ""), kind: "story" }), { keepMessages: Boolean(payload.waited) });
    case "createThreadTicket":
      return act(async () => {
        const thread = threadRecord(String(payload.threadId ?? ""));
        if (!thread) throw new Error("That thread is gone");
        const created = await store.createTicket({
          projectId: thread.projectId,
          title: thread.title,
          threadId: thread.id,
          stage: String(payload.stage ?? "backlog"),
          kind: "story",
          checkStart: true,
        });
        await autoMode.applyForThread(thread.id, { projectId: created.projectId ?? thread.projectId });
      });
    case "editTicket":
      return act(() => store.editTicket(String(payload.id), payload.fields ?? {}));
    case "acceptTicket":
      return act(() => store.acceptTicket(String(payload.id)));
    case "dismissTicket":
      return act(async () => {
        const id = String(payload.id);
        await store.dismissTicket(id);
        if (payload.close && board.ticketId === id) {
          board.ticketId = null;
          clearTicketExtras();
        }
      });
    case "dismissMove":
      return act(() => store.dismissMove(String(payload.id)));
    case "addComment":
      return act(() => store.addComment(String(payload.ticketId), { body: String(payload.body ?? "") }));
    case "editComment":
      return act(() => store.editComment(String(payload.id), String(payload.body ?? "")));
    case "deleteComment":
      return act(() => store.deleteComment(String(payload.id)));
    case "deleteTicket":
      return act(async () => {
        await store.deleteTicket(String(payload.id));
        board.ticketId = null;
        clearTicketExtras();
      });
    case "dismissBriefing":
      return act(async () => {
        board.briefing = null;
        if (board.ticket) await store.kvSet(`seen:${board.ticket.id}`, String(Date.now()));
      });
    case "setBoardRules":
      return act(() => store.setBoardRules(String(payload.projectId ?? board.projectId), {
        ageWarnDays: Number(payload.ageWarnDays),
        wipLimit: payload.wipLimit == null ? null : Number(payload.wipLimit),
      }));
    case "archiveSources":
      return act(() => handoff.archiveSources(String(payload.id)));
    case "retryHandoff":
      return act(() => handoff.retryHandoff(String(payload.id)));
    case "startWithoutHandoff":
      return act(() => handoff.startWithoutHandoff(String(payload.id)));
    case "startThread":
      return act(() => handoff.startThread(String(payload.ticketId ?? payload.id), {
        persona: payload.persona ?? null,
        prompt: String(payload.prompt ?? ""),
      }));
    case "startHandoff":
      return act(async () => {
        if (payload.pendingMove && payload.pendingMove.id && payload.pendingMove.stage) {
          // The handoff owns source archiving, so keep the transition archiving out of the move.
          const moved = await store.moveTicket(String(payload.pendingMove.id), String(payload.pendingMove.stage), "done", { deferArchive: true });
          const warning = moveWarning(moved);
          if (warning) board.note = warning;
        }
        await handoff.startHandoff(String(payload.ticketId ?? payload.id), {
          persona: payload.persona ?? null,
          prompt: String(payload.prompt ?? ""),
          sourceThreadIds: Array.isArray(payload.sourceThreadIds) ? payload.sourceThreadIds.map(String) : [],
          consolidate: Boolean(payload.consolidate),
        });
      });
    case "setPinned":
      return act(async () => {
        await threads.setPinned(String(payload.threadId), Boolean(payload.pinned));
        store.touch();
      });
    case "archiveThread":
      return act(async () => {
        await threads.archive(String(payload.threadId));
        store.touch();
      });
    case "maybeAutoLink": {
      actBackground(async () => { await github.maybeAutoLink(board.projectId); }, { action: "maybeAutoLink" });
      return { ok: true, state: boardSnapshot() };
    }
    case "linkRepo": {
      actBackground(async () => {
        const repo = await github.normalizeRepo(String(payload.repo ?? ""));
        await store.linkRepo(String(payload.projectId ?? board.projectId), repo);
      }, { action: "linkRepo", closeForm: Boolean(payload.closeForm) });
      return { ok: true, state: boardSnapshot() };
    }
    case "unlinkRepo":
      return act(() => store.unlinkRepo(String(payload.projectId ?? board.projectId), String(payload.repo)));
    case "searchIssues": {
      const projectId = board.projectId;
      const token = payload.token;
      const filters = payload.filters && typeof payload.filters === "object" ? payload.filters : {};
      void (async () => {
        try {
          const issues = await github.listIssues(projectId, { query: String(payload.query ?? ""), ...filters });
          send({ type: "issues", token, issues, error: null });
        } catch (error) {
          send({ type: "issues", token, issues: [], error: errorText(error) });
        }
      })();
      return { ok: true, state: boardSnapshot() };
    }
    case "importIssue": {
      actBackground(async () => {
        const ticket = await github.importIssue(board.projectId, String(payload.repo), Number(payload.number));
        board.ticketId = ticket.id;
        board.ticket = null;
        board.extrasKey = null;
        board.reviewsKey = null;
        board.reviewsWanted = false;
      }, { action: "importIssue", closeForm: true });
      return { ok: true, state: boardSnapshot() };
    }
    default:
      throw new Error(`Unknown board action ${name}`);
  }
}


/** @param {any} message */
export async function handleBoardPage(message) {
  if (message.type === "boot" || message.type === "state") {
    board.attached = true;
    if (message.type === "boot") {
      board.ticketId = null;
      clearTicketExtras();
      board.prepared = null;
      clearError();
      board.note = "";
      applyContext(host.context());
    }
    if (!board.initialized) await ensureBoardInit();
    else await refreshBoardNow(false);
    return { state: boardSnapshot() };
  }
  if (message.type === "action") return handleBoardAction(message);
  throw new Error(`Unknown board message ${String(message.type)}`);
}

export function isInitialized() {
  return board.initialized;
}

export async function onContextChange(value) {
  if (!board.initialized) return;
  await boardOnContext(value);
}

export function onStoreChange() {
  if (board.initialized && board.attached) scheduleBoardRefresh();
}

export function onPanelClosed(panelId) {
  if (String(panelId) === BOARD_PANEL) {
    board.attached = false;
  }
}
