// @ts-check
/**
 * Names a placeholder thread once, from what was said and which files changed.
 * Settings and the thread menu are the only controls.
 */
import { log, settings, toast } from "kagan/host";
import { next, reply, fail } from "kagan/jobs";
import { get, list, rename, sidebar } from "kagan/threads";
import { MAX_WORDS } from "./text.js";
import { isPlaceholder } from "./name.js";
import { decideName, hasEnoughEvidence, isFinalReason, isKeptTitleError } from "./policy.js";
import {
  ensureDb,
  loadState,
  loadStates,
  readLastModelSweepAt,
  readLastSweepAt,
  recordModelSweep,
  recordSweep,
  saveState,
} from "./store.js";
import { gatherSignal } from "./signal.js";
import { MAX_BATCH_SIZE, proposeTitlesWithModel } from "./model.js";

/** A failure as one message, including host error objects without a stack. */
function errorText(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && typeof error.message === "string") {
    return error.message;
  }
  const text = String(error);
  if (text && text !== "[object Object]") return text;
  try {
    return JSON.stringify(error) || "unknown error";
  } catch {
    return "unknown error";
  }
}

/** A failure as one log line, with the stack when the error has one. */
function describe(error) {
  return error instanceof Error ? (error.stack ?? error.message) : errorText(error);
}

/**
 * One queued piece of work: a sweep over every thread, a model batch, or one thread by id.
 * @typedef {{ kind: "sweep", force?: boolean }
 *   | { kind: "model-sweep", force?: boolean }
 *   | { kind: "model-thread", threadId: string, force?: boolean, notify?: boolean }
 *   | { kind: "thread", threadId: string }} Work
 */

/** @type {Work[]} */
const queue = [];
/** The drain loop's next wait, resolved by the next piece of work. */
let wake = null;
/** Per-thread serialization so `name-now` and background sweeps never race. */
/** @type {Map<string, Promise<unknown>>} */
const inFlight = new Map();

/** Queue work and wake the one drain loop; nothing runs on a timer of its own. */
function enqueue(work) {
  queue.push(work);
  if (wake) {
    const resume = wake;
    wake = null;
    resume();
  }
}

/**
 * Run `fn` serialized per threadId so concurrent events/sweeps and `name-now`
 * cannot double-rename or overwrite a settled row.
 * @template T
 * @param {string} threadId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function serializeThread(threadId, fn) {
  const prev = inFlight.get(threadId) || Promise.resolve();
  const nextRun = prev.catch(() => {}).then(fn);
  inFlight.set(threadId, nextRun);
  const done = () => {
    if (inFlight.get(threadId) === nextRun) inFlight.delete(threadId);
  };
  nextRun.then(done, done);
  return nextRun;
}

/** Settle a host job without letting a timed-out job throw out of the loop. */
function settleReply(jobId, value) {
  try {
    reply(jobId, value);
  } catch (error) {
    log("warn", `reply ${jobId}: ${describe(error)}`);
  }
}

/** Fail a host job without letting a timed-out job throw out of the loop. */
function settleFail(jobId, message) {
  try {
    fail(jobId, message);
  } catch (error) {
    log("warn", `fail ${jobId}: ${describe(error)}`);
  }
}

/** Resolve after `ms` milliseconds without blocking the script runtime. */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {string} message */
async function say(message) {
  try {
    await toast(message);
  } catch (error) {
    log("warn", `toast: ${describe(error)}`);
  }
}

/** Wait for the next job and answer it; runs for the life of the plugin. */
async function jobLoop() {
  for (;;) {
    let job;
    try {
      job = await next();
    } catch (error) {
      // The host closed the queue: this plugin is unloading.
      log("info", `job loop stopped: ${describe(error)}`);
      return;
    }
    dispatchJob(job).then(
      (value) => settleReply(job.id, value === undefined ? null : value),
      (error) => settleFail(job.id, String(error)),
    );
  }
}

/** Check on the interval and queue work due on the schedule. */
async function sweepLoop() {
  for (;;) {
    const current = cfg();
    try {
      if (current.enabled) {
        await ensureDb();
        if (current.mode === "model") {
          if (await dueForModelSweep()) enqueue({ kind: "model-sweep" });
        } else if (await dueForSweep()) {
          enqueue({ kind: "sweep" });
        }
      }
    } catch (error) {
      log("error", `sweep timer: ${describe(error)}`);
    }
    const waitSec =
      current.mode === "model" ? Math.max(60, current.intervalSec) : current.intervalSec;
    await delay(waitSec * 1000);
  }
}

/** Drain queued work in order, one batch at a time. */
async function drainLoop() {
  for (;;) {
    if (!queue.length) await new Promise((resolve) => (wake = resolve));
    wake = null;
    await drain();
  }
}

void jobLoop();
void sweepLoop();
void drainLoop();

/** One Run now pass at a time; the host busy state clears before a sweep ends. */
let runNowBusy = false;
/** Model retries back off from 5 minutes up to the schedule interval. */
let modelFailures = 0;
let modelRetryAt = 0;

function modelBackoffMs() {
  const cap = cfg().scheduleHours * 3600 * 1000;
  const base = 5 * 60 * 1000;
  return Math.min(cap, base * 2 ** Math.min(6, Math.max(0, modelFailures - 1)));
}

/**
 * @param {string} reason
 * @param {boolean} notify
 * @param {number} named threads an earlier batch of the same pass did name
 */
function noteModelFailure(reason, notify, named) {
  const first = modelFailures === 0;
  modelFailures += 1;
  modelRetryAt = Date.now() + modelBackoffMs();
  if (notify && first) {
    void say(modelFailureText(reason, true, named));
  }
}

/**
 * @param {string} reason
 * @param {boolean} retryLater
 * @param {number} [named] threads an earlier batch of the same pass did name
 */
function modelFailureText(reason, retryLater, named = 0) {
  const start = named
    ? `Named ${named} thread${named === 1 ? "" : "s"}, then the model failed`
    : "Could not name threads with the model";
  return `${start}: ${reason}. Check the provider and model in Settings${retryLater ? "; kagan tries again later" : ""}.`;
}

/**
 * @param {{ named: number, eligible: number }} result
 */
function modelPassText(result) {
  if (result.eligible === 0) return "No unnamed placeholder threads found.";
  return `Named ${result.named} of ${result.eligible} placeholder thread${result.eligible === 1 ? "" : "s"}.`;
}

function clearModelFailure() {
  modelFailures = 0;
  modelRetryAt = 0;
}

/**
 * Runs one naming pass now and reports the result as a toast, for the Run now
 * settings action. Starts in the background so the command replies before the
 * host's 10s timeout.
 */
async function runNow() {
  if (runNowBusy) {
    await say("Auto Name is already running.");
    return;
  }
  runNowBusy = true;
  try {
    let message;
    try {
      await ensureDb();
      if (cfg().mode === "model") {
        const { named, eligible, error } = await sweepWithModel({
          force: true,
          silentFailure: true,
        });
        if (error) {
          message = modelFailureText(error, false, named);
        } else {
          message = modelPassText({ named, eligible });
        }
      } else {
        const { named, seen } = await sweepAll({ force: true });
        message = `Checked ${seen} thread${seen === 1 ? "" : "s"}, named ${named}.`;
      }
    } catch (error) {
      log("warn", `run now: ${describe(error)}`);
      message = `Run now failed: ${errorText(error)}`;
    }
    await say(message);
  } finally {
    runNowBusy = false;
  }
}

/**
 * @param {import("kagan/jobs").Job} job
 * @returns {Promise<null>}
 */
async function dispatchJob(job) {
  if (job.kind === "event") {
    const threadId = typeof job.threadId === "string" ? job.threadId : "";
    const current = cfg();
    // In model mode, threads are batched on the schedule rather than per-event.
    if (threadId && current.enabled && current.mode === "deterministic") {
      enqueue({ kind: "thread", threadId });
    }
    return null;
  }

  if (job.kind === "command" && job.command === "name-now") {
    const threadId = typeof job.threadId === "string" ? job.threadId.trim() : "";
    if (!threadId) throw new Error("name-now requires a threadId");
    if (cfg().mode === "model") {
      // Model runs exceed the host's 10s command timeout, so queue and reply immediately.
      enqueue({ kind: "model-thread", threadId, force: true, notify: true });
      return null;
    }
    // The person asked, so the five-word bar and the setting do not apply.
    const outcome = await considerThread(threadId, { force: true });
    if (outcome === "failed") throw new Error(`Failed to name thread ${threadId}`);
    if (outcome === "named") await say("Named this thread.");
    else if (outcome === "kept") await say("This thread keeps its title.");
    else if (outcome === "skipped") await say("This thread already has a name.");
    else if (outcome === "hidden") await say("This thread is hidden or archived.");
    else if (outcome === "too-short" || outcome === "no-signal") {
      await say("Not enough evidence to name this thread yet.");
    }
    return null;
  }

  if (job.kind === "command" && job.command === "name-all-now") {
    if (cfg().mode === "model") enqueue({ kind: "model-sweep", force: true });
    else enqueue({ kind: "sweep", force: true });
    return null;
  }

  if (job.kind === "command" && job.command === "run-now") {
    // The sweep can outlast the host's 10s command timeout, so reply now and toast later.
    void runNow();
    return null;
  }

  throw new Error(`Unknown ${job.kind} job${job.kind === "command" ? `: ${job.command}` : ""}`);
}

async function drain() {
  while (queue.length) {
    const batch = queue.splice(0, queue.length);
    try {
      await runBatch(batch);
    } catch (error) {
      // One bad batch must not lose the rest of the queue.
      log("error", `drain: ${describe(error)}`);
      if (batch.some((work) => work.kind !== "thread" && work.force)) {
        await say(`Naming failed: ${errorText(error)}`);
      }
    }
  }
}

/**
 * A sweep covers every listed thread. One thread's event names that thread,
 * and the full list only when the check interval has elapsed.
 * @param {Work[]} batch
 */
async function runBatch(batch) {
  /** @type {Set<string>} */
  const focus = new Set();
  /** @type {Set<string>} */
  const modelFocus = new Set();
  let sweep = false;
  let forceSweep = false;
  let modelSweep = false;
  let forceModelSweep = false;

  for (const w of batch) {
    if (w.kind === "thread") focus.add(w.threadId);
    if (w.kind === "model-thread") modelFocus.add(w.threadId);
    if (w.kind === "sweep") {
      sweep = true;
      if (w.force) forceSweep = true;
    }
    if (w.kind === "model-sweep") {
      modelSweep = true;
      if (w.force) forceModelSweep = true;
    }
  }

  if (modelFocus.size) {
    const notify = batch.some((work) => work.kind === "model-thread" && work.notify);
    const result = await sweepWithModel({
      threadIds: [...modelFocus],
      force: true,
      silentFailure: true,
    });
    if (notify) {
      if (result.error) await say(modelFailureText(result.error, false, result.named));
      else if (result.named > 0) await say(result.named === 1 ? "Named this thread." : `Named ${result.named} threads.`);
      else if (result.kept > 0) await say("This thread keeps its title.");
      else if (result.skipped > 0) await say("This thread already has a name.");
      else if (result.unread > 0) await say("Could not read this thread. Try again later.");
      else if (result.eligible === 0) await say("Not enough evidence to name this thread yet.");
      else await say("No new title for this thread.");
    }
  }
  if (modelSweep && forceModelSweep) {
    const result = await sweepWithModel({ force: true, silentFailure: true });
    await say(
      result.error
        ? modelFailureText(result.error, false, result.named)
        : modelPassText(result),
    );
  } else if (modelSweep && (await dueForModelSweep())) {
    await sweepWithModel({ force: forceModelSweep });
  }

  if (focus.size && !sweep) {
    /** @type {Set<string>} */
    const seen = new Set();
    for (const id of focus) {
      seen.add(id);
      try {
        await considerThread(id);
      } catch (error) {
        log("warn", `consider ${id}: ${describe(error)}`);
      }
    }
    if (await dueForSweep()) await sweepAll({ skip: seen });
    return;
  }

  if (sweep && (forceSweep || (await dueForSweep()))) {
    const result = await sweepAll({ force: forceSweep });
    if (forceSweep) {
      await say(
        `Checked ${result.seen} thread${result.seen === 1 ? "" : "s"}, named ${result.named}.`,
      );
    }
  }
}

function cfg() {
  const s = settings() || {};
  const interval = typeof s.intervalSec === "boolean" ? NaN : Number(s.intervalSec);
  const maxWords = typeof s.maxWords === "boolean" ? NaN : Number(s.maxWords);
  const scheduleHours = typeof s.scheduleHours === "boolean" ? NaN : Number(s.scheduleHours);
  return {
    enabled: s.enabled === undefined ? true : s.enabled === true,
    mode: s.mode === "model" ? "model" : "deterministic",
    provider: typeof s.provider === "string" && s.provider.trim() ? s.provider.trim() : "opencode",
    model: typeof s.model === "string" ? s.model.trim() : "opencode-go/deepseek-v4.1-flash",
    scheduleHours:
      Number.isFinite(scheduleHours) && scheduleHours >= 1 && scheduleHours <= 168
        ? Math.floor(scheduleHours)
        : 3,
    intervalSec: Number.isFinite(interval) && interval >= 5 ? Math.floor(interval) : 45,
    maxWords:
      Number.isFinite(maxWords) &&
      Number.isInteger(maxWords) &&
      maxWords >= 1 &&
      maxWords <= MAX_WORDS
        ? maxWords
        : MAX_WORDS,
  };
}

async function dueForSweep() {
  return Date.now() - (await readLastSweepAt()) >= cfg().intervalSec * 1000;
}

async function dueForModelSweep() {
  if (Date.now() < modelRetryAt) return false;
  return Date.now() - (await readLastModelSweepAt()) >= cfg().scheduleHours * 3600 * 1000;
}

/**
 * A thread the window lists: not hidden and not archived.
 * @param {{ visibility?: string, archivedAt?: number | null }} thread
 */
function isListed(thread) {
  return thread.visibility !== "hidden" && !thread.archivedAt;
}

/**
 * True when the messages could not be read and no file changed: the project or
 * branch name alone does not say what the thread is about.
 * @param {import("./signal.js").Signal} signal
 */
function isUnread(signal) {
  return signal.eventsRead === false && !signal.paths.length;
}

/**
 * @param {{ skip?: Set<string>, force?: boolean }} [opts]
 * @returns {Promise<{ named: number, seen: number }>}
 */
async function sweepAll(opts = {}) {
  let named = 0;
  let seen = 0;
  if (!cfg().enabled && !opts.force) return { named, seen };

  const listed = await visibleThreads();
  await recordSweep();
  const targets = listed.filter((thread) => !opts.skip?.has(thread.id));
  seen = targets.length;
  if (!targets.length) {
    log("info", `sweep: named ${named}, seen ${seen}`);
    return { named, seen };
  }
  const states = await loadStates(targets.map((thread) => thread.id));
  const projects = new Map();

  for (const thread of targets) {
    const state = states.get(thread.id) ?? null;
    if (state?.settled) continue;
    try {
      const outcome = await considerThread(thread.id, {
        force: opts.force,
        thread,
        state,
        projects,
      });
      if (outcome === "named") named++;
    } catch (error) {
      log("warn", `consider ${thread.id}: ${describe(error)}`);
    }
  }
  log("info", `sweep: named ${named}, seen ${seen}`);
  return { named, seen };
}

/** Run one model sweep at a time so a manual and scheduled pass share one worker. */
let modelSweepChain = Promise.resolve();

/**
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function serializeModelSweep(fn) {
  const run = modelSweepChain.catch(() => {}).then(fn);
  modelSweepChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

/**
 * Run one batched model naming pass across either specific threads or all
 * listed placeholder threads.
 * @param {{ threadIds?: string[], force?: boolean, silentFailure?: boolean }} [opts]
 * @returns {Promise<{ named: number, eligible: number, kept: number, skipped: number, unread: number, error?: string }>}
 */
function sweepWithModel(opts = {}) {
  return serializeModelSweep(() => sweepWithModelOnce(opts));
}

/**
 * @param {{ threadIds?: string[], force?: boolean, silentFailure?: boolean }} [opts]
 * @returns {Promise<{ named: number, eligible: number, kept: number, skipped: number, unread: number, error?: string }>}
 */
async function sweepWithModelOnce(opts = {}) {
  const current = cfg();
  if (!current.enabled && !opts.force) {
    return { named: 0, eligible: 0, kept: 0, skipped: 0, unread: 0 };
  }

  /** @type {import("kagan/threads").Thread[]} */
  const threads = [];
  let states;
  let skipped = 0;
  let kept = 0;
  let unread = 0;
  if (opts.threadIds) {
    const ids = [...new Set(opts.threadIds.filter((id) => typeof id === "string" && id))];
    states = await loadStates(ids);
    for (const threadId of ids) {
      if (states.get(threadId)?.settled) {
        skipped++;
        continue;
      }
      try {
        const thread = await get(threadId);
        if (thread && typeof thread === "object") threads.push(thread);
        else unread++;
      } catch (error) {
        unread++;
        log("warn", `get ${threadId}: ${describe(error)}`);
      }
    }
  } else {
    threads.push(...(await visibleThreads()));
    states = await loadStates(threads.map((thread) => thread.id));
  }

  const projects = new Map();
  /** @type {Array<{ thread: import("kagan/threads").Thread, item: import("./model.js").ModelThreadItem }>} */
  const candidates = [];

  for (const thread of threads) {
    const threadId = thread.id;
    const state = states.get(threadId) ?? null;
    if (state?.settled) {
      skipped++;
      continue;
    }
    if (!opts.force && !isListed(thread)) continue;

    if (!isPlaceholder(thread.title)) {
      await remember({ threadId, title: thread.title, reason: "kept" });
      kept++;
      continue;
    }

    const signal = await gatherSignal(thread, { deep: true, projects });
    if (!opts.force && signal.eventsRead === false) continue;
    if (!opts.force && !hasEnoughEvidence(signal.prompt, signal.paths)) continue;
    if (isUnread(signal)) {
      unread++;
      continue;
    }
    if (!signal.prompt.trim() && !signal.paths.length && !signal.goal.length) continue;

    candidates.push({
      thread,
      item: {
        threadId,
        prompt: signal.prompt || signal.goal.join("\n"),
        recent: signal.recent,
        paths: signal.paths,
      },
    });
  }

  let named = 0;
  let answered = false;
  let error = "";
  for (let i = 0; i < candidates.length; i += MAX_BATCH_SIZE) {
    const chunk = candidates.slice(i, i + MAX_BATCH_SIZE);
    let titles;
    try {
      titles = await proposeTitlesWithModel(
        chunk.map((c) => c.item),
        {
          provider: current.provider,
          model: current.model,
          maxWords: current.maxWords,
        },
      );
      answered = true;
    } catch (failure) {
      error = errorText(failure);
      log("warn", `model sweep (${current.provider}): ${describe(failure)}`);
      break;
    }

    for (const { thread } of chunk) {
      const proposed = titles.get(thread.id);
      if (!proposed) continue;
      const result = await serializeThread(thread.id, async () => {
        const latest = await loadState(thread.id);
        if (latest?.settled) return "skipped";
        if (!opts.force && !cfg().enabled) return "skipped";
        try {
          await rename(thread.id, proposed);
        } catch (error) {
          if (isKeptTitleError(error)) {
            await remember({ threadId: thread.id, title: thread.title, reason: "kept" });
          } else {
            log("warn", `rename ${thread.id} → “${proposed}”: ${describe(error)}`);
          }
          return "skipped";
        }
        await remember({ threadId: thread.id, title: proposed, reason: "model" });
        log("info", `named ${thread.id}: “${thread.title}” → “${proposed}” (model)`);
        return "named";
      });
      if (result === "named") named++;
    }
  }

  if (error) {
    noteModelFailure(error, !opts.silentFailure, named);
    return { named, eligible: candidates.length, kept, skipped, unread, error };
  }
  if (answered) clearModelFailure();
  if (!opts.threadIds) await recordModelSweep();
  log("info", `model sweep: named ${named}, eligible ${candidates.length}`);
  return { named, eligible: candidates.length, kept, skipped, unread };
}

/**
 * @returns {Promise<import("kagan/threads").Thread[]>}
 */
async function visibleThreads() {
  try {
    const shown = sidebar()?.threads;
    if (Array.isArray(shown) && shown.length > 0) return shown.filter(isListed);
  } catch (error) {
    log("debug", `sidebar: ${describe(error)}`);
  }
  const all = await list({ archived: false, limit: 80 });
  return Array.isArray(all) ? all.filter(isListed) : [];
}

/** A failed row write is logged; it must not escape the batch. */
/**
 * @param {{ threadId: string, title: string,
 *   reason: import("./policy.js").NameReason }} name
 */
async function remember(name) {
  try {
    await saveState({ ...name, settled: true });
  } catch (error) {
    log("warn", `save ${name.threadId}: ${describe(error)}`);
  }
}

/**
 * The listed thread the window already holds, without a host call.
 * undefined: the window list is unavailable, so read it from the host.
 * null: the window lists threads but not this one (hidden or archived).
 * @param {string} threadId
 */
function listedThread(threadId) {
  let shown;
  try {
    shown = sidebar()?.threads;
  } catch (error) {
    log("debug", `sidebar: ${describe(error)}`);
    return undefined;
  }
  if (!Array.isArray(shown) || shown.length === 0) return undefined;
  const thread = shown.find((item) => item && item.id === threadId);
  return thread && isListed(thread) ? thread : null;
}

/**
 * @param {string} threadId
 * @param {{ force?: boolean, thread?: import("kagan/threads").Thread,
 *   state?: import("./store.js").NameState | null,
 *   projects?: Map<string, unknown> }} [opts]
 *   force: the person asked for this thread
 * @returns {Promise<"named" | "kept" | "hidden" | "skipped" | "too-short" | "no-signal" | "failed">}
 */
function considerThread(threadId, opts = {}) {
  if (!threadId) return Promise.resolve("skipped");
  return serializeThread(threadId, () => considerThreadSerialized(threadId, opts));
}

/**
 * @param {string} threadId
 * @param {{ force?: boolean, thread?: import("kagan/threads").Thread,
 *   state?: import("./store.js").NameState | null,
 *   projects?: Map<string, unknown> }} [opts]
 * @returns {Promise<"named" | "kept" | "hidden" | "skipped" | "too-short" | "no-signal" | "failed">}
 */
async function considerThreadSerialized(threadId, opts = {}) {
  if (!cfg().enabled && !opts.force) return "skipped";

  const state = opts.state !== undefined ? opts.state : await loadState(threadId);
  if (state?.settled) return "skipped";

  let thread = opts.thread;
  if (!thread) {
    const listed = listedThread(threadId);
    if (listed === null && !opts.force) return "hidden";
    thread = listed;
    if (!thread) {
      try {
        thread = await get(threadId);
      } catch (error) {
        log("warn", `get ${threadId}: ${describe(error)}`);
        return "failed";
      }
      if (!thread || typeof thread !== "object") return "failed";
      if (!opts.force && !isListed(thread)) return "hidden";
    }
  }

  if ((state?.title && thread.title !== state.title) || !isPlaceholder(thread.title)) {
    await remember({ threadId, title: thread.title, reason: "kept" });
    return "kept";
  }

  const signal = await gatherSignal(thread, { deep: true, projects: opts.projects });
  if (isUnread(signal)) return "failed";
  const decision = decideName({
    currentTitle: thread.title,
    autoTitle: state?.title,
    goal: signal.goal,
    recent: signal.recent,
    prompt: signal.prompt,
    paths: signal.paths,
    project: signal.project,
    maxWords: cfg().maxWords,
    force: opts.force,
    eventsRead: signal.eventsRead,
  });

  if (!decision.title) {
    // Settle it so a finished thread is not re-scored on every sweep.
    if (isFinalReason(decision.reason)) {
      await remember({ threadId, title: thread.title, reason: decision.reason });
      return "kept";
    }
    return decision.reason === "too-short" ? "too-short" : "no-signal";
  }

  // Re-check enabled right before mutating the host on automatic runs.
  if (!opts.force && !cfg().enabled) return "skipped";

  try {
    await rename(threadId, decision.title);
  } catch (error) {
    if (isKeptTitleError(error)) {
      const latest = await loadState(threadId);
      if (!latest?.settled) {
        await remember({ threadId, title: thread.title, reason: "kept" });
      }
      return "kept";
    }
    log("warn", `rename ${threadId} → “${decision.title}”: ${describe(error)}`);
    return "failed";
  }

  await remember({ threadId, title: decision.title, reason: decision.reason });
  log("info", `named ${threadId}: “${thread.title}” → “${decision.title}” (${decision.reason})`);
  return "named";
}
