// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { query } = await import("kagan/database");
const store = await import("./store.js");
const handoffStore = await import("./store-handoff.js");
const handoff = await import("./handoff.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const proc = await import("./test/support/kagan-process.js");
await store.ready();

const HANDOFF = "## Handoff\n\n### Goal\nShip it\n\n### Completed\n- A change\n\n### Verified\nTests pass\n";

async function setup(threadIds = ["thr_s"]) {
  const projectId = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id: projectId, kind: "project", name: projectId, path: `/tmp/${projectId}`, sort: 1 });
  const ticket = await store.createTicket({ projectId, title: "Handoff", kind: "task" });
  threads.state.threads.clear();
  threads.state.sent.length = 0;
  threads.state.pasted.length = 0;
  threads.state.spawned.length = 0;
  threads.state.queues.clear();
  threads.state.queueCalls.length = 0;
  threads.state.unqueueCalls.length = 0;
  threads.state.queueError = null;
  threads.state.unqueueError = null;
  threads.state.archiveError = null;
  threads.state.output = "before\n";
  host.state.pasted.length = 0;
  host.state.toasts.length = 0;
  host.state.openedThreads.length = 0;
  for (const [index, id] of threadIds.entries()) {
    threads.addThread(id, { projectId, title: id });
    await store.attach(ticket.id, id, null, index === 0 ? "writer" : "reviewer");
  }
  return ticket;
}

function flush() { return new Promise(resolve => setImmediate(resolve)); }

test("a handoff asks the source, saves the reply and archives it once the successor starts", async () => {
  const ticket = await setup();
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_s"], persona: null, prompt: "Go" });
  await flush();
  assert.equal(threads.state.sent.length, 1);
  assert.match(threads.state.sent[0].text, /## Handoff/);
  assert.equal((await handoffStore.readHandoff(ticket.id)).status, "collecting");

  threads.state.output = "before\n" + HANDOFF;
  await handoff.collectHandoff("thr_s");
  const detail = await (await import("./board-data.js")).detail(ticket.id);
  assert.equal(detail.comments.length, 1);
  assert.match(detail.comments[0].body, /### Goal/);
  assert.equal(detail.comments[0].threadId, "thr_s");
  assert.equal(threads.state.spawned.length, 1);
  assert.equal(threads.state.threads.get("thr_s").archivedAt, 1);
  assert.equal(await handoffStore.readHandoff(ticket.id), null);
  assert.ok(host.state.toasts.length >= 1);
  assert.equal(host.state.pasted.length, 1);
  assert.match(host.state.pasted[0].text, /## Handoff/);
});

test("a reply without Goal and Verified fails the job and spawns nothing", async () => {
  const ticket = await setup(["thr_b"]);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_b"], persona: null });
  await flush();
  threads.state.output = "before\nI finished the work but wrote no handoff.";
  await handoff.collectHandoff("thr_b");
  const job = await handoffStore.readHandoff(ticket.id);
  assert.equal(job.status, "failed");
  assert.match(job.error, /Goal and Verified/);
  assert.equal(threads.state.spawned.length, 0);
});

test("consolidation waits for every source and starts one successor from all handoffs", async () => {
  const ticket = await setup(["thr_one", "thr_two"]);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_one", "thr_two"], persona: null, consolidate: true });
  await flush();
  threads.state.output = "before\n" + HANDOFF;
  await handoff.collectHandoff("thr_one");
  assert.equal(threads.state.spawned.length, 0);
  assert.equal((await handoffStore.readHandoff(ticket.id)).done, 1);
  await handoff.collectHandoff("thr_two");
  assert.equal(threads.state.spawned.length, 1);
  assert.match(host.state.pasted[0].text, /### From thr_one/);
  assert.match(host.state.pasted[0].text, /### From thr_two/);
  assert.equal(threads.state.threads.get("thr_one").archivedAt, 1);
  assert.equal(threads.state.threads.get("thr_two").archivedAt, 1);
});

test("a failed successor settle resumes the saved thread instead of spawning another", async () => {
  const ticket = await setup(["thr_src"]);
  threads.addThread("thr_next", { projectId: ticket.projectId, title: "Successor" });
  await handoffStore.saveHandoffJob(ticket.id, { sourceThreadIds: ["thr_src"], baselines: { thr_src: 0 }, nextThreadId: "thr_next" }, "handing-off", null);
  await store.attach(ticket.id, "thr_next");
  await handoffStore.addHandoffComment(ticket.id, "thr_src", null, HANDOFF);
  assert.equal(threads.state.threads.get("thr_src").archivedAt, null, "the source is live before the handoff resumes");
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_src"], persona: null });
  assert.equal(threads.state.spawned.length, 0);
  assert.equal(threads.state.threads.get("thr_src").archivedAt, 1);
  assert.ok(host.state.pasted.some(item => item.id === "thr_next"));
});

test("a source that has not written anything yet stays handing off", async () => {
  const ticket = await setup();
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_s"], persona: null, prompt: "Go" });
  await flush();
  await handoff.collectHandoff("thr_s");
  assert.equal((await handoffStore.readHandoff(ticket.id)).status, "collecting");
  assert.equal(threads.state.spawned.length, 0);
});

test("a source that cannot be read stays waiting to archive", async () => {
  const ticket = await setup(["thr_src"]);
  await handoffStore.saveHandoffJob(ticket.id, { sourceThreadIds: ["thr_src"], baselines: { thr_src: 0 }, nextThreadId: "thr_next" }, "awaiting-archive", null);
  threads.state.readError = new Error("database locked");
  try {
    await assert.rejects(() => handoff.archiveSources(ticket.id), /source thread/);
  } finally {
    threads.state.readError = null;
  }
  assert.equal((await handoffStore.readHandoff(ticket.id)).status, "awaiting-archive");
});

test("starting without a handoff spawns a successor and leaves sources live", async () => {
  const ticket = await setup(["thr_keep"]);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_keep"], persona: null, prompt: "Skip it" });
  await flush();
  await handoff.startWithoutHandoff(ticket.id);
  assert.equal(threads.state.spawned.length, 1);
  assert.equal(threads.state.threads.get("thr_keep").archivedAt, null);
  assert.equal(await handoffStore.readHandoff(ticket.id), null);
});

test("spawnForTicket reuses a live ready writer environment when the ticket has none", async () => {
  const ticket = await setup(["thr_writer", "thr_reviewer"]);
  threads.state.threads.get("thr_writer").environmentId = "env_writer";
  threads.state.threads.get("thr_reviewer").environmentId = "env_reviewer";
  threads.state.environments.set("env_writer", { id: "env_writer", status: "ready", provider: "worktree", path: "/tmp/w" });
  threads.state.environments.set("env_reviewer", { id: "env_reviewer", status: "ready", provider: "worktree", path: "/tmp/r" });
  await handoff.spawnForTicket(ticket, { persona: null, prompt: "" });
  assert.deepEqual(threads.state.spawned.at(-1).options.environment, { kind: "reuse", environmentId: "env_writer" });
});

test("spawnForTicket falls back to another attached thread with a live environment", async () => {
  const ticket = await setup(["thr_writer", "thr_reviewer"]);
  threads.state.threads.get("thr_writer").environmentId = "env_dead";
  threads.state.threads.get("thr_writer").archivedAt = 1;
  threads.state.threads.get("thr_reviewer").environmentId = "env_reviewer";
  threads.state.environments.set("env_dead", { id: "env_dead", status: "destroyed", provider: "worktree" });
  threads.state.environments.set("env_reviewer", { id: "env_reviewer", status: "ready", provider: "worktree", path: "/tmp/r" });
  await handoff.spawnForTicket(ticket, { persona: null, prompt: "" });
  assert.deepEqual(threads.state.spawned.at(-1).options.environment, { kind: "reuse", environmentId: "env_reviewer" });
});

test("spawnForTicket cuts new worktrees from origin/HEAD or origin/main and falls back cleanly", async () => {
  const ticket = await setup([]);
  try {
    proc.state.handler = (program, args) => {
      const command = args.join(" ");
      if (command === "rev-parse --verify HEAD") return { exitCode: 0, stdout: "abc123\n", stderr: "" };
      if (command === "symbolic-ref --short refs/remotes/origin/HEAD") return { exitCode: 0, stdout: "origin/trunk\n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    await handoff.spawnForTicket(ticket, { persona: null, prompt: "" });
    assert.deepEqual(threads.state.spawned.at(-1).options.environment, {
      kind: "worktree", baseBranch: "origin/trunk", branch: `kanban/${ticket.number}`,
    });

    proc.state.handler = (program, args) => {
      const command = args.join(" ");
      if (command === "rev-parse --verify HEAD") return { exitCode: 0, stdout: "abc123\n", stderr: "" };
      if (command === "rev-parse --verify origin/main") return { exitCode: 0, stdout: "def456\n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    await handoff.spawnForTicket(ticket, { persona: null, prompt: "" });
    assert.deepEqual(threads.state.spawned.at(-1).options.environment, {
      kind: "worktree", baseBranch: "origin/main", branch: `kanban/${ticket.number}`,
    });

    proc.state.handler = (_program, args) => {
      if (args.join(" ") === "rev-parse --verify HEAD") return { exitCode: 0, stdout: "abc123\n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    await handoff.spawnForTicket(ticket, { persona: null, prompt: "" });
    assert.deepEqual(threads.state.spawned.at(-1).options.environment, {
      kind: "worktree", branch: `kanban/${ticket.number}`,
    });
  } finally {
    proc.reset();
  }
});

test("a successor that comes up in error status is archived and the failure surfaces", async () => {
  const ticket = await setup([]);
  await assert.rejects(
    () => handoff.spawnForTicket(ticket, {
      persona: null,
      prompt: "",
      onSpawned: (thread) => { thread.status = "error"; },
    }),
    /failed to start/,
  );
  const spawn = threads.state.spawned.at(-1);
  assert.equal(threads.state.threads.get(spawn.id).archivedAt, 1);
});

test("a successor whose settle fails is archived and the original error surfaces", async () => {
  const ticket = await setup([]);
  threads.state.sendHook = () => { throw new Error("provider crashed"); };
  try {
    await assert.rejects(
      () => handoff.spawnForTicket(ticket, { persona: null, prompt: "Continue", autoSend: true }),
      /provider crashed/,
    );
  } finally {
    threads.state.sendHook = null;
  }
  const spawn = threads.state.spawned.at(-1);
  assert.equal(threads.state.threads.get(spawn.id).archivedAt, 1);
});

test("a failure after spawn archives best-effort even when archiving fails", async () => {
  const ticket = await setup([]);
  const logsBefore = host.state.logs.length;
  threads.state.archiveError = new Error("archive locked");
  try {
    await assert.rejects(
      () => handoff.spawnForTicket(ticket, {
        persona: null,
        prompt: "",
        onSpawned: () => { throw new Error("follow-up failed"); },
      }),
      /follow-up failed/,
    );
  } finally {
    threads.state.archiveError = null;
  }
  const spawn = threads.state.spawned.at(-1);
  assert.equal(threads.state.threads.get(spawn.id).archivedAt, null);
  assert.ok(host.state.logs.slice(logsBefore).some(entry => /Couldn't archive failed thread/.test(entry.message)));
});

const QUEUED_MESSAGES = [
  { id: 11, text: "Please keep the migration test green", origin: null },
  {
    id: 12,
    text: "Kanban supervisor wake for project prj_demo:\n- Ticket #1 changed",
    origin: { kind: "plugin", pluginId: "dev.kagan.kanban", userGesture: false },
  },
  { id: 13, text: "Child thr_child finished its turn", source: "child" },
];

function queueForwardRows(ticketId) {
  return query("SELECT effect_id, status, result_json FROM effect_ledger WHERE ticket_id = ? AND kind = 'queue-forward' ORDER BY effect_id", [ticketId]);
}

test("ticket handoff forwards queued user and wake messages to the successor before archiving", async () => {
  const ticket = await setup(["thr_queue_src"]);
  threads.state.queues.set("thr_queue_src", QUEUED_MESSAGES.map(message => ({ ...message })));
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_queue_src"], persona: null, prompt: "Go" });
  threads.state.output = "before\n" + HANDOFF;
  await handoff.collectHandoff("thr_queue_src");

  assert.equal(threads.state.spawned.length, 1);
  const nextId = threads.state.spawned[0].id;
  assert.equal(threads.state.threads.get("thr_queue_src").archivedAt, 1);
  const forwarded = threads.state.sent.filter(item => item.id === nextId).map(item => item.text);
  assert.deepEqual(forwarded, QUEUED_MESSAGES.map(message => message.text));
  assert.equal(threads.state.queues.get("thr_queue_src").length, 0);
  assert.deepEqual(
    threads.state.unqueueCalls.filter(call => call.id === "thr_queue_src").map(call => call.message),
    [11, 12, 13],
  );

  const rows = await queueForwardRows(ticket.id);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => String(row.status) === "done"));
  const byId = new Map(rows.map(row => {
    const parsed = JSON.parse(String(row.result_json));
    return [parsed.messageId, parsed];
  }));
  assert.equal(byId.get(11).messageKind, "user");
  assert.equal(byId.get(12).messageKind, "system-wake");
  assert.equal(byId.get(13).messageKind, "child-wake");
});

test("ticket handoff retries queued forwarding without duplicating when archive is retried", async () => {
  const ticket = await setup(["thr_queue_retry"]);
  threads.state.queues.set("thr_queue_retry", QUEUED_MESSAGES.slice(0, 2).map(message => ({ ...message })));
  threads.state.unqueueError = new Error("queue locked");
  threads.state.archiveError = new Error("archive locked");
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_queue_retry"], persona: null, prompt: "Go" });
  threads.state.output = "before\n" + HANDOFF;
  await handoff.collectHandoff("thr_queue_retry");

  const nextId = threads.state.spawned[0].id;
  assert.equal(threads.state.threads.get("thr_queue_retry").archivedAt, null);
  assert.equal((await handoffStore.readHandoff(ticket.id)).status, "awaiting-archive");
  assert.equal(threads.state.sent.filter(item => item.id === nextId).length, 2);
  assert.equal(threads.state.queues.get("thr_queue_retry").length, 2);

  threads.state.unqueueError = null;
  threads.state.archiveError = null;
  await handoff.archiveSources(ticket.id);
  assert.equal(threads.state.threads.get("thr_queue_retry").archivedAt, 1);
  assert.equal(threads.state.queues.get("thr_queue_retry").length, 0);
  assert.equal(threads.state.sent.filter(item => item.id === nextId).length, 2, "retry never duplicates forwarded messages");
  assert.equal(await handoffStore.readHandoff(ticket.id), null);
  assert.equal((await queueForwardRows(ticket.id)).length, 2);
});
