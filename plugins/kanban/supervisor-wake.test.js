// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { createSupervisorWake, formatWakePrompt } = await import("./supervisor-wake.js");

const tick = () => new Promise(resolve => setImmediate(resolve));

function harness(overrides = {}) {
  const modes = new Map();
  const ticketsByThread = new Map();
  const threads = new Map();
  const busy = new Set();
  const sent = [];
  const logs = [];
  const timers = [];
  let readThreadOverride = null;
  let sendOverride = null;

  const deps = {
    getMode: async (projectId) => modes.get(projectId) ?? { projectId, mode: "manual", modeEpoch: 0, supervisorThreadId: null },
    projectsWithSupervisor: async (threadId) => [...modes.entries()]
      .filter(([, current]) => current.supervisorThreadId === threadId)
      .map(([projectId]) => projectId),
    ticketOfThread: async (threadId) => ticketsByThread.get(threadId) ?? null,
    readThread: async (threadId) => {
      if (readThreadOverride) return readThreadOverride(threadId);
      const thread = threads.get(threadId);
      if (!thread) throw new Error(`No thread ${threadId}`);
      return thread;
    },
    send: async (threadId, text) => {
      if (sendOverride) return sendOverride(threadId, text);
      sent.push({ id: threadId, text });
    },
    isBusy: (threadId) => busy.has(threadId),
    log: (level, message) => logs.push({ level, message }),
    schedule: (fn, ms) => {
      const timer = { fn, ms, cancelled: false, fired: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    coalesceMs: 25,
    ...overrides,
  };
  const wake = createSupervisorWake(deps);

  function addProject(projectId, mode = "supervised", supervisorThreadId = "thr_sup") {
    modes.set(projectId, { projectId, mode, modeEpoch: 1, supervisorThreadId });
  }
  function addThread(threadId, extra = {}) {
    const thread = { id: threadId, archivedAt: null, status: "idle", ...extra };
    threads.set(threadId, thread);
    return thread;
  }
  function addTicket(ticket) {
    return { id: ticket.id, projectId: ticket.projectId, number: ticket.number ?? 1, title: ticket.title ?? "Ticket", ...ticket };
  }
  function attach(threadId, ticket) {
    ticketsByThread.set(threadId, addTicket(ticket));
  }
  async function fireTimers() {
    let guard = 0;
    while (timers.some(timer => !timer.cancelled && !timer.fired)) {
      for (const timer of timers) {
        if (timer.cancelled || timer.fired) continue;
        timer.fired = true;
        timer.fn();
      }
      await tick();
      if (++guard > 10) break;
    }
  }
  return {
    wake, modes, threads, busy, sent, logs, timers,
    deps,
    addProject, addThread, attach, fireTimers,
    setReadThread(fn) { readThreadOverride = fn; },
    setSend(fn) { sendOverride = fn; },
  };
}

for (const type of ["thread.waiting", "thread.idle", "thread.failed", "thread.exited", "thread.turn.ended"]) {
  test(`attached non-supervisor ${type} wakes the supervisor once`, async () => {
    const h = harness();
    h.addProject("prj_1");
    h.addThread("thr_sup");
    h.addThread("thr_worker");
    h.attach("thr_worker", { id: "tkt_1", projectId: "prj_1", number: 7, title: "Ship the widget" });

    const result = await h.wake.handleThreadEvent({ type, threadId: "thr_worker" });
    assert.equal(result.handled, true);
    assert.equal(result.queued, true);
    assert.equal(h.sent.length, 0, "the debounce window has not elapsed yet");
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 25);

    await h.fireTimers();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].id, "thr_sup");
    assert.match(h.sent[0].text, /#7 Ship the widget/);
    assert.match(h.sent[0].text, /thr_worker/);
    assert.match(h.sent[0].text, /kg kanban brief --project prj_1 --json/);
    assert.match(h.sent[0].text, /quiet: true/);
  });
}

test("thread.turn.ended followed by thread.waiting coalesces into one wake", async () => {
  const h = harness();
  h.addProject("prj_1");
  h.addThread("thr_sup");
  h.addThread("thr_worker");
  h.attach("thr_worker", { id: "tkt_1", projectId: "prj_1", number: 2, title: "Coalesce" });

  await h.wake.handleThreadEvent({ type: "thread.turn.ended", threadId: "thr_worker" });
  const waiting = await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_worker" });
  assert.equal(waiting.coalesced, true);
  await h.wake.handleThreadEvent({ type: "thread.idle", threadId: "thr_worker" });
  assert.equal(h.timers.length, 1, "only one debounce timer is scheduled");
  await h.fireTimers();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /finished its turn/);

  const repeated = await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_worker" });
  assert.equal(repeated.coalesced, true);
  await h.fireTimers();
  assert.equal(h.sent.length, 1, "the settled completion does not wake again");

  await h.wake.handleThreadEvent({ type: "thread.turn.started", threadId: "thr_worker" });
  await h.wake.handleThreadEvent({ type: "thread.turn.ended", threadId: "thr_worker" });
  await h.fireTimers();
  assert.equal(h.sent.length, 2, "a new turn can wake again");
});

for (const kind of ["created", "edited", "moved", "verdict"]) {
  test(`ticket ${kind} by another actor wakes the supervisor`, async () => {
    const h = harness();
    h.addProject("prj_1");
    h.addThread("thr_sup");
    const result = await h.wake.handleTicketChange({
      kind,
      projectId: "prj_1",
      ticketId: "tkt_1",
      number: 4,
      title: "Ticket change",
      stage: "review",
      resolution: "done",
      verdict: "APPROVE",
      actorThreadId: "thr_worker",
    });
    assert.equal(result.handled, true);
    assert.equal(result.queued, true);
    await h.fireTimers();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].id, "thr_sup");
    assert.match(h.sent[0].text, /#4 Ticket change/);
    assert.match(h.sent[0].text, /kg kanban brief --project prj_1 --json/);
    if (kind === "moved") assert.match(h.sent[0].text, /moved to review/);
    if (kind === "verdict") assert.match(h.sent[0].text, /received verdict APPROVE/);
  });
}

test("rapid ticket changes coalesce into one wake that names every change", async () => {
  const h = harness();
  h.addProject("prj_1");
  h.addThread("thr_sup");
  const base = { projectId: "prj_1", ticketId: "tkt_1", number: 3, title: "Burst", actorThreadId: "thr_worker" };
  await h.wake.handleTicketChange({ ...base, kind: "created" });
  await h.wake.handleTicketChange({ ...base, kind: "edited" });
  await h.wake.handleTicketChange({ ...base, kind: "moved", stage: "in-progress", resolution: "done" });
  await h.wake.handleTicketChange({ ...base, kind: "verdict", verdict: "REQUEST_CHANGES" });
  assert.equal(h.timers.length, 1);
  await h.fireTimers();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /#3 Burst was created/);
  assert.match(h.sent[0].text, /#3 Burst was edited/);
  assert.match(h.sent[0].text, /#3 Burst moved to in-progress/);
  assert.match(h.sent[0].text, /#3 Burst received verdict REQUEST_CHANGES/);
});

test("a human ticket change (no actor thread) wakes the supervisor", async () => {
  const h = harness();
  h.addProject("prj_1");
  h.addThread("thr_sup");
  const result = await h.wake.handleTicketChange({
    kind: "edited", projectId: "prj_1", ticketId: "tkt_1", number: 5, title: "Human edit", actorThreadId: null,
  });
  assert.equal(result.queued, true);
  await h.fireTimers();
  assert.equal(h.sent.length, 1);
});

test("manual mode and an unset supervisor stay silent", async () => {
  const h = harness();
  h.addProject("prj_manual", "manual", "thr_sup");
  h.addProject("prj_none", "supervised", null);
  h.addThread("thr_sup");
  h.addThread("thr_worker_1");
  h.addThread("thr_worker_2");
  h.attach("thr_worker_1", { id: "tkt_1", projectId: "prj_manual", number: 1, title: "Manual" });
  h.attach("thr_worker_2", { id: "tkt_2", projectId: "prj_none", number: 2, title: "No supervisor" });

  const manualThread = await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_worker_1" });
  assert.equal(manualThread.skipped, true);
  assert.equal(manualThread.reason, "manual-mode");
  const manualTicket = await h.wake.handleTicketChange({ kind: "created", projectId: "prj_manual", ticketId: "tkt_1", number: 1, title: "Manual", actorThreadId: "thr_worker_1" });
  assert.equal(manualTicket.skipped, true);
  assert.equal(manualTicket.reason, "manual-mode");

  const noneThread = await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_worker_2" });
  assert.equal(noneThread.skipped, true);
  assert.equal(noneThread.reason, "no-supervisor");
  const noneTicket = await h.wake.handleTicketChange({ kind: "created", projectId: "prj_none", ticketId: "tkt_2", number: 2, title: "None", actorThreadId: "thr_worker_2" });
  assert.equal(noneTicket.skipped, true);
  assert.equal(noneTicket.reason, "no-supervisor");

  assert.equal(h.timers.length, 0);
  await h.fireTimers();
  assert.equal(h.sent.length, 0);
});

test("the supervisor's own thread events and ticket mutations never wake it", async () => {
  const h = harness();
  h.addProject("prj_1", "supervised", "thr_sup");
  h.addThread("thr_sup");
  h.attach("thr_sup", { id: "tkt_sup", projectId: "prj_1", number: 9, title: "Supervisor ticket" });

  const selfThread = await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_sup" });
  assert.equal(selfThread.skipped, true);
  assert.equal(selfThread.reason, "supervisor-event");
  const selfFinish = await h.wake.handleThreadEvent({ type: "thread.turn.ended", threadId: "thr_sup" });
  assert.equal(selfFinish.skipped, true);
  const selfTicket = await h.wake.handleTicketChange({ kind: "moved", projectId: "prj_1", ticketId: "tkt_sup", number: 9, title: "Supervisor ticket", stage: "review", actorThreadId: "thr_sup" });
  assert.equal(selfTicket.skipped, true);
  assert.equal(selfTicket.reason, "supervisor-event");

  assert.equal(h.timers.length, 0);
  await h.fireTimers();
  assert.equal(h.sent.length, 0);
});

test("events while the supervisor is busy coalesce into one trailing wake when it finishes", async () => {
  const h = harness();
  h.addProject("prj_1");
  h.addThread("thr_sup");
  h.addThread("thr_worker");
  h.attach("thr_worker", { id: "tkt_1", projectId: "prj_1", number: 6, title: "Busy work" });
  h.busy.add("thr_sup");

  await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_worker" });
  await h.wake.handleTicketChange({ kind: "moved", projectId: "prj_1", ticketId: "tkt_1", number: 6, title: "Busy work", stage: "review", actorThreadId: "thr_worker" });
  assert.equal(h.timers.length, 0, "no timer is scheduled while the supervisor is busy");
  assert.equal(h.sent.length, 0);
  assert.equal(h.wake.pending("prj_1").length, 2);

  h.busy.delete("thr_sup");
  await h.wake.handleThreadEvent({ type: "thread.turn.ended", threadId: "thr_sup" });
  assert.equal(h.sent.length, 1, "one trailing wake is sent when the supervisor finishes");
  assert.equal(h.sent[0].id, "thr_sup");
  assert.match(h.sent[0].text, /Thread thr_worker/);
  assert.match(h.sent[0].text, /moved to review/);
  assert.equal(h.wake.pending("prj_1").length, 0);

  await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_sup" });
  await h.wake.handleThreadEvent({ type: "thread.idle", threadId: "thr_sup" });
  assert.equal(h.sent.length, 1, "extra finish events do not double-wake");
});

test("a queued wake that fires while the supervisor is busy waits for the finish", async () => {
  const h = harness();
  h.addProject("prj_1");
  h.addThread("thr_sup");
  h.addThread("thr_worker");
  h.attach("thr_worker", { id: "tkt_1", projectId: "prj_1", number: 8, title: "Queued" });

  await h.wake.handleThreadEvent({ type: "thread.idle", threadId: "thr_worker" });
  assert.equal(h.timers.length, 1);
  h.busy.add("thr_sup");
  await h.fireTimers();
  assert.equal(h.sent.length, 0);
  assert.equal(h.wake.pending("prj_1").length, 1);

  h.busy.delete("thr_sup");
  await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_sup" });
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /Thread thr_worker/);
});

test("missing, archived, unreadable and failing supervisors are graceful no-ops", async () => {
  const h = harness();
  h.addProject("prj_1");
  let seq = 0;
  const attachWorker = () => {
    const threadId = `thr_worker_${++seq}`;
    h.addThread(threadId);
    h.attach(threadId, { id: `tkt_${seq}`, projectId: "prj_1", number: 10 + seq, title: "Missing" });
    return threadId;
  };

  h.setReadThread(async () => null);
  let worker = attachWorker();
  const missing = await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: worker });
  assert.equal(missing.handled, true);
  await h.fireTimers();
  assert.equal(h.sent.length, 0);

  h.setReadThread(async () => ({ id: "thr_sup", archivedAt: 123, status: "idle" }));
  worker = attachWorker();
  await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: worker });
  await h.fireTimers();
  assert.equal(h.sent.length, 0);

  h.setReadThread(async () => { throw new Error("database locked"); });
  worker = attachWorker();
  await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: worker });
  await h.fireTimers();
  assert.equal(h.sent.length, 0);
  assert.ok(h.logs.some(entry => entry.level === "warn" && /supervisor thread/.test(entry.message)));

  h.setReadThread(null);
  h.addThread("thr_sup");
  h.setSend(async () => { throw new Error("send failed"); });
  worker = attachWorker();
  await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: worker });
  await h.fireTimers();
  assert.equal(h.sent.length, 0);
  assert.ok(h.logs.some(entry => entry.level === "warn" && /Couldn't wake supervisor/.test(entry.message)));
});

test("the default timer scheduler coalesces a burst", async () => {
  const sent = [];
  const threads = new Map([["thr_sup", { id: "thr_sup", archivedAt: null }]]);
  const wake = createSupervisorWake({
    getMode: async () => ({ mode: "supervised", modeEpoch: 1, supervisorThreadId: "thr_sup" }),
    projectsWithSupervisor: async () => [],
    ticketOfThread: async () => null,
    readThread: async (id) => threads.get(id) ?? null,
    send: async (id, text) => { sent.push({ id, text }); },
    isBusy: () => false,
    log: () => {},
    coalesceMs: 5,
  });
  const base = { kind: "edited", projectId: "prj_1", ticketId: "tkt_1", number: 1, title: "Timed", actorThreadId: "thr_worker" };
  await wake.handleTicketChange(base);
  await wake.handleTicketChange({ ...base, kind: "moved", stage: "review" });
  assert.equal(sent.length, 0);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Timed was edited/);
  assert.match(sent[0].text, /moved to review/);
});

for (const type of ["thread.turn.ended", "thread.waiting", "thread.idle", "thread.failed", "thread.exited"]) {
  test(`done-ticket ${type} does not wake the supervisor`, async () => {
    const h = harness();
    h.addProject("prj_1");
    h.addThread("thr_sup");
    h.addThread("thr_worker");
    h.attach("thr_worker", { id: "tkt_done", projectId: "prj_1", number: 11, title: "Already done", stage: "done" });

    const result = await h.wake.handleThreadEvent({ type, threadId: "thr_worker" });
    assert.equal(result.handled, false);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "ticket-done");
    assert.equal(h.timers.length, 0);
    await h.fireTimers();
    assert.equal(h.sent.length, 0);
  });
}

test("a direct child of the supervisor does not queue a duplicate wake", async () => {
  const h = harness();
  h.addProject("prj_1");
  h.addThread("thr_sup");
  h.addThread("thr_child", { parentThreadId: "thr_sup" });
  h.attach("thr_child", { id: "tkt_child", projectId: "prj_1", number: 12, title: "Child work", stage: "in-progress" });

  const result = await h.wake.handleThreadEvent({ type: "thread.turn.ended", threadId: "thr_child" });
  assert.equal(result.handled, false);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "direct-child");
  assert.equal(h.timers.length, 0);
  await h.fireTimers();
  assert.equal(h.sent.length, 0);
});

test("a direct child identified from the event payload is deduplicated too", async () => {
  const h = harness();
  h.addProject("prj_1");
  h.addThread("thr_sup");
  h.addThread("thr_child_payload");
  h.attach("thr_child_payload", { id: "tkt_child_payload", projectId: "prj_1", number: 14, title: "Payload child", stage: "in-progress" });

  const result = await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_child_payload", parentThreadId: "thr_sup" });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "direct-child");
  assert.equal(h.timers.length, 0);
  await h.fireTimers();
  assert.equal(h.sent.length, 0);
});

test("an unreadable thread parent never drops a wake", async () => {
  const h = harness();
  h.addProject("prj_1");
  h.addThread("thr_sup");
  h.addThread("thr_worker_err");
  h.attach("thr_worker_err", { id: "tkt_err", projectId: "prj_1", number: 15, title: "Unknown parent", stage: "in-progress" });
  h.setReadThread(async (threadId) => {
    if (threadId === "thr_worker_err") throw new Error("database locked");
    const thread = h.threads.get(threadId);
    if (!thread) throw new Error(`No thread ${threadId}`);
    return thread;
  });

  const result = await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_worker_err" });
  assert.equal(result.handled, true);
  assert.equal(result.queued, true);
  await h.fireTimers();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /#15 Unknown parent/);
});

test("a non-child thread on an active ticket still wakes the supervisor", async () => {
  const h = harness();
  h.addProject("prj_1");
  h.addThread("thr_sup");
  h.addThread("thr_other_parent");
  h.addThread("thr_worker", { parentThreadId: "thr_other_parent" });
  h.attach("thr_worker", { id: "tkt_active", projectId: "prj_1", number: 13, title: "Active work", stage: "in-progress" });

  const result = await h.wake.handleThreadEvent({ type: "thread.waiting", threadId: "thr_worker" });
  assert.equal(result.handled, true);
  assert.equal(result.queued, true);
  await h.fireTimers();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].id, "thr_sup");
  assert.match(h.sent[0].text, /#13 Active work/);
});

test("formatWakePrompt names the project, items, brief command and quiet rule", () => {
  const text = formatWakePrompt("prj_x", [{ text: "Ticket #1 Demo was created" }]);
  assert.match(text, /project prj_x/);
  assert.match(text, /Ticket #1 Demo was created/);
  assert.match(text, /kg kanban brief --project prj_x --json/);
  assert.match(text, /quiet: true/);
});
