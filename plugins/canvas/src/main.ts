import { fail, next, reply, type Job } from "kagan/jobs";
import { post } from "kagan/panel";
import { context, log, onContextChanged, openPanel, pasteIntoThread, setStatus, threadOnScreen, writeClipboardPng } from "kagan/host";
import { send as sendChat } from "kagan/chat";
import { migrate, query, transaction } from "kagan/database";
import { get, project, projects, send as sendThread } from "kagan/threads";
import { mkdir, readFile } from "fs/promises";
import process from "process";
import { runCli, runPage, runTool, threadCanvas, type Deps } from "./host/actions.ts";
import { IMAGE_FOLDER } from "./host/images.ts";
import { parseRequest } from "./host/bridge.ts";
import { errorMessage } from "./errors.ts";
import { defaultName } from "./host/names.ts";
import { PANEL_ID, type Heard, type Look, type PluginMessage } from "./protocol.ts";
import { createSqlRows } from "./host/sql.ts";
import { createStore } from "./host/store.ts";
import { PngUploads } from "./host/upload.ts";
import { waitingLine } from "./host/waiting.ts";
import type { Doc } from "./model.ts";

const png = new PngUploads();
const store = createStore(createSqlRows({ migrate, query, transaction }));

/** Asked for while the panel was closed. The page takes it when it loads. */
let waitingLook: Look | null = null;

/** The canvas of the thread on screen, which the activity strip speaks about. */
let beside: string | undefined;

const deps: Deps = {
  store,
  png,
  async announce(doc) {
    if (doc.name === beside) showWaiting(doc);
    await tell({ push: "changed", name: doc.name, rev: doc.rev });
  },
  async moved(threadId, name) {
    if (threadId !== undefined) await tell({ push: "moved", threadId, name });
    await lookBeside();
  },
  look: showLook,
  waitingLook() {
    const look = waitingLook;
    waitingLook = null;
    return look;
  },
  tell: tellAgent,
  readFile: (path) => readFile(path),
  imageFolder: async () => {
    await mkdir(IMAGE_FOLDER, { recursive: true });
    return `${process.dataDir}/${IMAGE_FOLDER}`;
  },
  defaultName: (threadId) => defaultName(threadId, { thread: get, project, projects }),
  writePng: writeClipboardPng,
};

const UNLOADED = "the plugin was unloaded";

void jobLoop();
void watchContext();

function loopError(loop: string, error: unknown): void {
  const message = errorMessage(error);
  if (message !== UNLOADED) log("error", `${loop} stopped: ${message}`);
}

async function jobLoop(): Promise<void> {
  for (;;) {
    let job: Job;
    try {
      job = await next();
    } catch (error) {
      loopError("job loop", error);
      return;
    }
    handle(job).then(
      (value) => reply(job.id, value),
      (error) => fail(job.id, errorMessage(error)),
    );
  }
}

function showWaiting(doc: Doc | undefined): void {
  const line = waitingLine(doc);
  setStatus(line?.text ?? null, line === null ? undefined : { tone: "needs", tooltip: line.tooltip });
}

/** Finds the canvas of the thread on screen and says whether it waits for the person, also while the panel is closed. */
async function lookBeside(): Promise<void> {
  const { threadId } = context();
  try {
    const name = threadId === undefined ? undefined : await threadCanvas(deps, threadId);
    // Looking must not make the canvas.
    const doc = name === undefined ? undefined : await store.find(name);
    // The person went on to another thread meanwhile, and that look answers.
    if (context().threadId !== threadId) return;
    beside = name;
    showWaiting(doc);
  } catch (error) {
    log("warn", `activity strip: ${errorMessage(error)}`);
  }
}

async function watchContext(): Promise<void> {
  let seen: string | undefined;
  let toldThread: string | null | undefined;
  let toldProject: string | null | undefined;
  for (;;) {
    const current = context();
    if (current.threadId !== seen) void lookBeside();
    seen = current.threadId;
    const threadId = current.threadId ?? null;
    const projectId = current.projectId ?? null;
    if (threadId !== toldThread || projectId !== toldProject) {
      toldThread = threadId;
      toldProject = projectId;
      await tell({ push: "context", threadId, projectId });
    }
    try {
      await onContextChanged();
    } catch (error) {
      loopError("context loop", error);
      return;
    }
  }
}

async function tell(message: PluginMessage): Promise<void> {
  // The page is gone while its panel is closed. Nothing is lost: the page asks again when it opens.
  await post(PANEL_ID, message).catch(() => undefined);
}

async function showLook(look: Look, threadId: string | undefined): Promise<boolean> {
  // An agent at work in another thread must not pull the person's view away.
  if (threadId !== undefined && !threadOnScreen(threadId)) return false;
  waitingLook = await post(PANEL_ID, { push: "look", ...look } satisfies PluginMessage).then(
    () => null,
    () => look,
  );
  await openPanel(PANEL_ID);
  return true;
}

/**
 * A chat takes the words as a prompt. kagan refuses that for a terminal, and for a chat in the
 * middle of a reply; a known agent then gets them typed, with Enter. Any other program gets them
 * pasted without Enter: in a shell, Enter would run the person's words as a command.
 */
async function tellAgent(threadId: string, text: string): Promise<Heard> {
  try {
    await sendChat(threadId, text);
    return "sent";
  } catch (refused) {
    log("debug", `chat ${threadId}: ${errorMessage(refused)}`);
  }
  try {
    const { agent } = await get(threadId);
    if (agent !== null) {
      await sendThread(threadId, text);
      return "sent";
    }
    await pasteIntoThread(threadId, text);
    return "pasted";
  } catch (refused) {
    log("debug", `thread ${threadId}: ${errorMessage(refused)}`);
    return "missed";
  }
}

async function handle(job: Job): Promise<unknown> {
  if (job.kind === "tool") return tool(job);
  if (job.kind === "cli") return cli(job);
  if (job.kind === "command") {
    if (job.command === "open" || job.command === "show") await openPanel(PANEL_ID);
    return null;
  }
  if (job.kind === "page") {
    // Check the message first. Then answer in the background: the page hears the result as a message, not as this reply.
    const parsed = parseRequest(job.message);
    if (!parsed.ok) {
      if (parsed.id !== null) await tell({ reply: parsed.id, ok: false, error: parsed.error });
      else log("warn", parsed.error);
      return null;
    }
    void answer(parsed.request);
    return null;
  }
  throw new Error(`Unknown job ${job.kind}`);
}

async function tool(job: Job): Promise<{ text: string; isError?: boolean }> {
  const input = job.input !== null && typeof job.input === "object" ? (job.input as Record<string, unknown>) : {};
  try {
    return { text: await runTool(deps, String(job.name), input, typeof job.threadId === "string" ? job.threadId : undefined) };
  } catch (error) {
    return { text: errorMessage(error), isError: true };
  }
}

async function cli(job: Job): Promise<{ exitCode: number; stdout?: string; stderr?: string }> {
  const argv = Array.isArray(job.argv) ? job.argv.map(String) : [];
  return runCli(deps, String(job.command), argv, typeof job.threadId === "string" ? job.threadId : undefined);
}

async function answer(request: Parameters<typeof runPage>[1]): Promise<void> {
  try {
    const value = await runPage(deps, request, context());
    await tell({ reply: request.id, ok: true, value: value ?? {} });
  } catch (error) {
    await tell({ reply: request.id, ok: false, error: errorMessage(error) });
  }
}
