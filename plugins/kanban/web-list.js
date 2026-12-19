// @ts-check
// Plugin side of the list page: snapshots, actions and pushes. Nothing polls: the page requests
// state once and hears changes pushed from store or context updates.
import * as host from "kagan/host";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import * as boardData from "./board-data.js";
import { isBusy } from "./busy.js";
import { errorText, panelController } from "./web-panel.js";

const LIST_PANEL = "list";

const list = {
  initialized: false,
  initPromise: null,
  busy: false,
  error: "",
  tickets: [],
  prefs: { collapsed: new Set(), onlyNeeds: false },
  rev: 0,
};

function listSnapshot() {
  list.rev += 1;
  const sidebar = threads.sidebar();
  const context = host.context();
  const onScreen = [];
  const busyIds = [];
  for (const thread of sidebar.threads) {
    try {
      if (host.threadOnScreen(thread.id)) onScreen.push(thread.id);
    } catch { /* the host cannot say */ }
    if (isBusy(thread.id)) busyIds.push(thread.id);
  }
  return {
    rev: list.rev,
    busy: list.busy,
    error: list.error,
    tickets: list.tickets,
    sidebar: { projects: sidebar.projects, threads: sidebar.threads },
    context: { threadId: context.threadId ?? null, projectId: context.projectId ?? null },
    onScreen,
    busyIds,
    prefs: { collapsed: [...list.prefs.collapsed], onlyNeeds: list.prefs.onlyNeeds },
  };
}

const panel = panelController({
  panel: LIST_PANEL,
  state: list,
  snapshot: listSnapshot,
  refresh: refreshListData,
});
const { schedulePush: scheduleListPush, scheduleRefresh: scheduleListRefresh, act: listAct } = panel;

async function refreshListData() {
  try {
    const projects = await threads.projects();
    const data = await boardData.board(projects.map((project) => project.id));
    list.tickets = data.tickets;
    list.error = "";
  } catch (error) {
    list.error = errorText(error);
  }
}

async function ensureListInit() {
  if (list.initPromise) return list.initPromise;
  list.initPromise = (async () => {
    const saved = await store.kvJson("sidebar", []);
    list.prefs.collapsed = new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : []);
    list.prefs.onlyNeeds = Boolean(await store.kvJson("sidebar-focus", false));
    await refreshListData();
    list.initialized = true;
    scheduleListPush();
  })().catch((error) => {
    list.initPromise = null;
    throw error;
  });
  return list.initPromise;
}

/** @param {any} payload */
function openBoardLink(payload) {
  const props = payload.ticketId
    ? { projectId: String(payload.projectId ?? ""), ticketId: String(payload.ticketId) }
    : { projectId: String(payload.projectId ?? ""), ticketId: null };
  return host.openPanel("board", props);
}

/** @param {any} message */
async function handleListAction(message) {
  const name = String(message.name ?? "");
  const payload = message.payload && typeof message.payload === "object" ? message.payload : {};
  if (!list.initialized) await ensureListInit();
  switch (name) {
    case "openRow":
      return listAct(async () => {
        if (payload.threadId) await host.openThread(String(payload.threadId));
        else await openBoardLink(payload);
      });
    case "newThread":
      return listAct(async () => {
        const projectId = typeof payload.projectId === "string" && payload.projectId ? payload.projectId : undefined;
        await host.openNewThread(projectId ? { projectId } : undefined);
      });
    case "rowAction":
      return listAct(async () => {
        if (payload.action === "pin") {
          await Promise.all((payload.threadIds ?? []).map((id) => threads.setPinned(String(id), Boolean(payload.pinned))));
          store.touch();
        } else if (payload.action === "archive") {
          for (const id of payload.threadIds ?? []) await threads.archive(String(id));
          store.touch();
        } else if (payload.action === "board") {
          await openBoardLink(payload);
        } else {
          throw new Error(`Unknown row action ${String(payload.action)}`);
        }
      });
    case "setCollapsed":
      return listAct(async () => {
        list.prefs.collapsed = new Set(Array.isArray(payload.collapsed) ? payload.collapsed.map(String) : []);
        await store.kvSet("sidebar", JSON.stringify([...list.prefs.collapsed]));
      });
    case "setOnlyNeeds":
      return listAct(async () => {
        list.prefs.onlyNeeds = Boolean(payload.onlyNeeds);
        await store.kvSet("sidebar-focus", JSON.stringify(list.prefs.onlyNeeds));
      });
    default:
      throw new Error(`Unknown list action ${name}`);
  }
}


/** @param {any} message */
export async function handleListPage(message) {
  if (message.type === "state") {
    await ensureListInit();
    await refreshListData();
    return { state: listSnapshot() };
  }
  if (message.type === "action") return handleListAction(message);
  throw new Error(`Unknown list message ${String(message.type)}`);
}

export function isInitialized() {
  return list.initialized;
}

export function onContextChange() {
  if (list.initialized) scheduleListPush();
}

export function onStoreChange() {
  if (list.initialized) scheduleListRefresh();
}
