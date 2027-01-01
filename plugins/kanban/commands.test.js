// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { execute, cli } = await import("./cli.js");
const commands = await import("./commands.js");
const store = await import("./store.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const processHost = await import("./test/support/kagan-process.js");
const mode = await import("./mode.js");
const supervisorWake = await import("./supervisor-wake.js");
await store.ready();

function context(projectId, threadId = null) {
  return {
    flags: {}, args: [], projectId, ticketContext: { projectId, threadId },
    project: () => projectId, thread: (ref) => ref ?? threadId,
  };
}

async function project() {
  const id = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

test("rank reports the new Backlog place", async () => {
  const projectId = await project();
  const a = await store.createTicket({ projectId, title: "A", kind: "task" });
  await store.createTicket({ projectId, title: "B", kind: "task" });
  const result = await execute({ command: "ticket", argv: ["rank", a.id, "--bottom", "--json"], projectId, threadId: null });
  assert.deepEqual(result.backlogRank, { position: 2, of: 2 });
});

test("show returns the ticket detail and comments", async () => {
  const projectId = await project();
  const t = await store.createTicket({ projectId, title: "Show", kind: "task" });
  await store.addComment(t.id, { body: "A note" });
  const detail = await execute({ command: "ticket", argv: ["show", t.id, "--json"], projectId, threadId: null });
  assert.equal(detail.comments[0].body, "A note");
  assert.equal(detail.number, t.number);
});

test("an agent cannot archive another thread or delete a ticket without Done", async () => {
  const projectId = await project();
  const t = await store.createTicket({ projectId, title: "Gate", kind: "task" });
  threads.addThread("thr_gate_a", { projectId });
  threads.addThread("thr_gate_b", { projectId });
  host.state.values.agentMoveToDone = false;
  await assert.rejects(() => execute({ command: "ticket", argv: ["remove", "thr_gate_b"], projectId, threadId: "thr_gate_a" }), /Archiving another thread/);
  await assert.rejects(() => execute({ command: "ticket", argv: ["delete", t.id], projectId, threadId: "thr_gate_a" }), /needs Agents can move to Done/);
  host.state.values.agentMoveToDone = true;
});

test("an issue import from an agent is proposed, not accepted", async () => {
  const projectId = await project();
  threads.addThread("thr_import", { projectId });
  processHost.state.handler = (program, args) => {
    if (args[0] === "repo") return { exitCode: 0, stdout: "owner/name\n", stderr: "" };
    if (args[0] === "issue" && args[1] === "view") return { exitCode: 0, stdout: JSON.stringify({ title: "Imported", body: "Body", url: "https://example.test/1", comments: [] }), stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "unexpected" };
  };
  host.state.values.agentAutoApproveAdds = false;
  const ticket = await execute({ command: "repos", argv: ["import", "owner/name", "1", "--json"], projectId, threadId: "thr_import" });
  assert.equal(ticket.proposed, true);
  assert.equal(ticket.kind, null);
  await assert.rejects(() => execute({ command: "repos", argv: ["import", "owner/name", "1"], projectId, threadId: null }), /already on this board/);
  host.state.values.agentAutoApproveAdds = true;
  processHost.state.handler = null;
});

test("a repo issue list continues when one repo fails", async () => {
  const projectId = await project();
  await store.linkRepo(projectId, "good/one");
  await store.linkRepo(projectId, "bad/two");
  processHost.state.handler = (program, args) => {
    const repo = args[args.indexOf("--repo") + 1];
    if (repo === "bad/two") return { exitCode: 1, stdout: "", stderr: "boom" };
    return { exitCode: 0, stdout: JSON.stringify([{ number: 1, title: "Issue", url: "u", labels: [], assignees: [], author: { login: "a" } }]), stderr: "" };
  };
  const issues = await execute({ command: "repos", argv: ["issues", "--json"], projectId, threadId: null });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].repo, "good/one");
  processHost.state.handler = null;
});

test("kanban CLI ticket mutations wake the supervisor unless the supervisor made them", async (t) => {
  const projectId = await project();
  const supervisorId = `thr_sup_${Math.random().toString(36).slice(2, 8)}`;
  const workerId = `thr_worker_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(supervisorId, { projectId, status: "idle" });
  await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: supervisorId, actorThreadId: null });
  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  t.after(() => supervisorWake.resetSupervisorWake());

  const created = await execute({ command: "ticket", argv: ["add", "Command ticket", "--kind", "task", "--json"], projectId, threadId: workerId });
  await new Promise(resolve => setImmediate(resolve));
  let flushed = await supervisorWake.flushPending(projectId);
  assert.equal(flushed.woke, true);
  assert.equal(threads.state.sent.length, 1);
  assert.match(threads.state.sent[0].text, /Command ticket was created/);

  await execute({ command: "ticket", argv: ["edit", created.id, "--title", "By supervisor", "--json"], projectId, threadId: supervisorId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(supervisorWake.pendingWakes(projectId).length, 0);
  assert.equal(threads.state.sent.length, 1);

  await execute({ command: "ticket", argv: ["edit", created.id, "--title", "By worker", "--json"], projectId, threadId: workerId });
  await new Promise(resolve => setImmediate(resolve));
  flushed = await supervisorWake.flushPending(projectId);
  assert.equal(flushed.woke, true);
  assert.equal(threads.state.sent.length, 2);
  assert.match(threads.state.sent[1].text, /By worker was edited/);

  await execute({ command: "move", argv: ["in-progress", created.id, "--json"], projectId, threadId: workerId });
  await new Promise(resolve => setImmediate(resolve));
  flushed = await supervisorWake.flushPending(projectId);
  assert.equal(flushed.woke, true);
  assert.equal(threads.state.sent.length, 3);
  assert.match(threads.state.sent[2].text, /moved to in-progress/);

  await execute({ command: "ticket", argv: ["verdict", created.id, "approve", "--note", "Looks good", "--json"], projectId, threadId: workerId });
  await new Promise(resolve => setImmediate(resolve));
  flushed = await supervisorWake.flushPending(projectId);
  assert.equal(flushed.woke, true);
  assert.equal(threads.state.sent.length, 4);
  assert.match(threads.state.sent[3].text, /received verdict APPROVE/);
});

test("ticket new asks for a thread when the thread id is missing or empty", async () => {
  const projectId = await project();
  for (const threadId of [null, undefined, "", "   "]) {
    const result = await cli({ kind: "cli", command: "ticket", argv: ["new"], projectId, threadId });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /Name a thread or pass a thread id/);
    assert.doesNotMatch(result.stderr, /plain identifier/);
  }
  const blankArg = await cli({ kind: "cli", command: "ticket", argv: ["new", "  "], projectId, threadId: null });
  assert.equal(blankArg.exitCode, 1);
  assert.match(blankArg.stderr, /Name a thread or pass a thread id/);
  threads.addThread("thr_new_ok", { projectId, title: "New ticket thread" });
  const created = await execute({ command: "ticket", argv: ["new", "thr_new_ok", "--kind", "task", "--json"], projectId, threadId: null });
  assert.equal(created.title, "New ticket thread");
  assert.equal((await store.ticketOfThread("thr_new_ok")).id, created.id);
});

test("ticket start --send refuses manual mode and forwards autoSend in supervised and auto modes", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Send prompt", kind: "task" });
  threads.state.spawned.length = 0;
  const refused = await cli({ kind: "cli", command: "ticket", argv: ["start", ticket.id, "--send", "--json"], projectId, threadId: null });
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /--send/);
  assert.match(refused.stderr, /manual mode/);
  assert.equal(threads.state.spawned.length, 0);

  for (const boardMode of ["supervised", "auto"]) {
    await mode.setMode(projectId, { mode: boardMode });
    const ctx = context(projectId);
    ctx.flags = { send: true, json: true, persona: "worker" };
    const calls = [];
    const result = await commands.startTicketThread(ctx, ticket.id, async (id, options) => {
      calls.push({ id, options });
      return /** @type {any} */ ({ id: "thr_stub" });
    });
    assert.equal(result.id, "thr_stub");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, ticket.id);
    assert.equal(calls[0].options.autoSend, true);
    assert.equal(calls[0].options.send, undefined);
    assert.equal(calls[0].options.persona, "worker");
  }

  await mode.setMode(projectId, { mode: "supervised" });
  threads.state.spawned.length = 0;
  const started = await cli({ kind: "cli", command: "ticket", argv: ["start", ticket.id, "--send", "--json"], projectId, threadId: null });
  assert.equal(started.exitCode, 0, started.stderr);
  assert.equal(threads.state.spawned.length, 1);
});
