// @ts-check
import * as threads from "kagan/threads";
import { normalizeEventType } from "./events.js";

// A thread's `status` says only whether its program runs. Whether it is mid-turn comes from its turn events,
// so the list keeps that here: the job loop records each event, and a load reads each running thread's latest.
const busy = new Set();
const known = new Set();
const TURN = new Set(["thread.turn.started"]);
const QUIET = new Set(["thread.turn.ended", "thread.waiting", "thread.idle", "thread.exited", "thread.stopped", "thread.failed"]);

/** True while the thread's program is working on a turn. */
export function isBusy(threadId) {
  return busy.has(threadId);
}

/** Records one thread event from the job loop. Returns true when the busy state changed. */
export function record(type, threadId) {
  const kind = normalizeEventType(type);
  const had = busy.has(threadId);
  if (TURN.has(kind)) {
    busy.add(threadId);
    known.add(threadId);
  } else if (QUIET.has(kind)) {
    busy.delete(threadId);
    known.add(threadId);
  }
  return had !== busy.has(threadId);
}

/** Reads the latest turn event of each running thread, so the list is right before the next event lands. */
export async function seed(running) {
  await Promise.all(running.slice(0, 40).map(async thread => {
    known.add(thread.id);
    const latest = await threads.events(thread.id, { limit: 8, order: "desc" }).catch(() => []);
    const turn = latest.find(event => {
      const kind = normalizeEventType(event.type);
      return TURN.has(kind) || QUIET.has(kind);
    });
    if (turn) record(String(turn.type), thread.id);
  }));
}

/** Seeds only threads whose turn state has not been observed yet via seed() or record(). */
export async function seedMissing(running) {
  const unseen = running.filter(thread => thread && !known.has(thread.id));
  if (!unseen.length) return;
  await seed(unseen);
}
