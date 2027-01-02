// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { run } = await import("kagan/database");
const store = await import("./store.js");
const handoff = await import("./handoff.js");
const threads = await import("./test/support/kagan-threads.js");
const proc = await import("./test/support/kagan-process.js");
const { execute } = await import("./cli.js");
await store.ready();

const uid = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;

async function project() {
  const id = uid("prj");
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

function readyEnvironment(projectId, id, path) {
  threads.state.environments.set(id, { id, projectId, path, status: "ready", provider: "worktree" });
  return id;
}

async function setTicketEnvironment(ticketId, environmentId) {
  await run("UPDATE ticket SET environment_id = ? WHERE id = ?", [environmentId, ticketId]);
}

async function addAttachedThread(projectId, ticketId, threadId, role, environmentId, extra = {}) {
  threads.addThread(threadId, { projectId, environmentId, status: "idle", ...extra });
  await store.attach(ticketId, threadId, null, role);
}

test("starting a reviewer thread does not clobber a live writer environment", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Reviewer env", kind: "task", stage: "in-progress" });
  const writerEnv = uid("env_writer");
  readyEnvironment(projectId, writerEnv, "/tmp/writer-worktree");
  const writerThread = uid("thr_writer");
  await addAttachedThread(projectId, ticket.id, writerThread, "writer", writerEnv);
  await setTicketEnvironment(ticket.id, writerEnv);

  const reviewerEnv = uid("env_reviewer");
  readyEnvironment(projectId, reviewerEnv, "/tmp/reviewer-worktree");
  threads.state.spawned.length = 0;
  await handoff.startThread(ticket.id, {
    persona: null,
    prompt: "",
    role: "reviewer",
    onSpawned: (thread) => { thread.environmentId = reviewerEnv; },
  });

  assert.deepEqual(threads.state.spawned.at(-1)?.options.environment, { kind: "reuse", environmentId: writerEnv });
  assert.equal((await store.ticketRow(ticket.id)).environmentId, writerEnv, "live writer environment stays the ticket environment");
});

test("move review recovers from a destroyed or missing ticket environment using an attached writer environment", async () => {
  for (const variant of ["destroyed", "missing"]) {
    const projectId = await project();
    const ticket = await store.createTicket({ projectId, title: `Move ${variant}`, kind: "task", stage: "in-progress" });
    const writerEnv = uid("env_writer");
    const writerPath = `/tmp/writer-${writerEnv}`;
    readyEnvironment(projectId, writerEnv, writerPath);
    await addAttachedThread(projectId, ticket.id, uid("thr_writer"), "writer", writerEnv, { status: "active" });

    const deadEnv = uid(`env_${variant}`);
    if (variant === "destroyed") {
      threads.state.environments.set(deadEnv, { id: deadEnv, projectId, path: `/tmp/retired-${deadEnv}`, status: "destroyed", provider: "worktree" });
    }
    await setTicketEnvironment(ticket.id, deadEnv);

    const statusCwds = [];
    proc.reset();
    proc.state.handler = (program, args, options) => {
      if (program === "git" && args[0] === "status") {
        statusCwds.push(options?.cwd);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    try {
      const moved = await store.moveTicket(ticket.id, "review");
      assert.equal(moved.stage, "review");
      assert.equal(moved.environmentId, writerEnv);
      assert.equal((await store.ticketRow(ticket.id)).environmentId, writerEnv);
      assert.ok(statusCwds.includes(writerPath), "the clean-worktree gate reads the attached writer worktree");
    } finally {
      proc.reset();
    }
  }
});

test("ticket start recovers from a destroyed or missing ticket environment and repairs it", async () => {
  for (const variant of ["destroyed", "missing"]) {
    const projectId = await project();
    const ticket = await store.createTicket({ projectId, title: `Start ${variant}`, kind: "task" });
    const writerEnv = uid("env_writer");
    readyEnvironment(projectId, writerEnv, `/tmp/writer-${writerEnv}`);
    await addAttachedThread(projectId, ticket.id, uid("thr_writer"), "writer", writerEnv);

    const deadEnv = uid(`env_${variant}`);
    if (variant === "destroyed") {
      threads.state.environments.set(deadEnv, { id: deadEnv, projectId, path: `/tmp/retired-${deadEnv}`, status: "destroyed", provider: "worktree" });
    }
    await setTicketEnvironment(ticket.id, deadEnv);

    threads.state.spawned.length = 0;
    const started = await execute({ command: "ticket", argv: ["start", ticket.id, "--role", "implementer", "--json"], projectId, threadId: null });
    assert.ok(started.id);
    assert.deepEqual(threads.state.spawned.at(-1)?.options.environment, { kind: "reuse", environmentId: writerEnv });
    assert.equal((await store.ticketRow(ticket.id)).environmentId, writerEnv);
  }
});

test("ticket attach repairs a null, destroyed, or missing ticket environment and keeps a live one", async () => {
  for (const variant of ["null", "destroyed", "missing"]) {
    const projectId = await project();
    const ticket = await store.createTicket({ projectId, title: `Attach ${variant}`, kind: "task" });
    const env = uid("env_writer");
    readyEnvironment(projectId, env, `/tmp/attach-${env}`);
    const threadId = uid("thr_writer");
    threads.addThread(threadId, { projectId, environmentId: env, status: "idle" });

    if (variant === "destroyed") {
      const dead = uid("env_dead");
      threads.state.environments.set(dead, { id: dead, projectId, status: "destroyed", provider: "worktree" });
      await setTicketEnvironment(ticket.id, dead);
    } else if (variant === "missing") {
      await setTicketEnvironment(ticket.id, uid("env_missing"));
    }

    await execute({ command: "ticket", argv: ["attach", ticket.id, threadId, "--json"], projectId, threadId: null });
    assert.equal((await store.ticketRow(ticket.id)).environmentId, env);
  }

  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Keep live", kind: "task" });
  const writerEnv = uid("env_writer");
  readyEnvironment(projectId, writerEnv, `/tmp/live-${writerEnv}`);
  const writerThread = uid("thr_writer");
  await addAttachedThread(projectId, ticket.id, writerThread, "writer", writerEnv);
  await setTicketEnvironment(ticket.id, writerEnv);
  const reviewerEnv = uid("env_reviewer");
  readyEnvironment(projectId, reviewerEnv, `/tmp/reviewer-${reviewerEnv}`);
  const reviewerThread = uid("thr_reviewer");
  threads.addThread(reviewerThread, { projectId, environmentId: reviewerEnv, status: "idle" });
  await execute({ command: "ticket", argv: ["attach", ticket.id, reviewerThread, "--role", "reviewer", "--json"], projectId, threadId: null });
  assert.equal((await store.ticketRow(ticket.id)).environmentId, writerEnv);
});

test("move --override bypasses worktree read errors and stage skips on retired worktrees", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Retired review", kind: "task", stage: "in-progress" });
  const env = uid("env_retired");
  threads.state.environments.set(env, { id: env, projectId, path: `/tmp/retired-${env}`, status: "ready", provider: "worktree" });
  await setTicketEnvironment(ticket.id, env);
  proc.reset();
  proc.state.handler = (program) => {
    if (program === "git") return { exitCode: 1, stdout: "", stderr: "not a git repository" };
    return { exitCode: 1, stdout: "", stderr: "unexpected" };
  };
  try {
    await assert.rejects(() => store.moveTicket(ticket.id, "review"), /Could not read the worktree status/);
    const reviewed = await execute({ command: "move", argv: ["review", ticket.id, "--override", "--json"], projectId, threadId: null });
    assert.equal(reviewed.stage, "review");
  } finally {
    proc.reset();
  }

  const merged = await store.createTicket({ projectId, title: "Already merged", kind: "task", stage: "in-progress", description: "## Acceptance criteria\n\n- [ ] Still open\n" });
  const dead = uid("env_dead");
  threads.state.environments.set(dead, { id: dead, projectId, path: `/tmp/dead-${dead}`, status: "destroyed", provider: "worktree" });
  await setTicketEnvironment(merged.id, dead);
  await assert.rejects(() => store.moveTicket(merged.id, "done"), /Stages cannot be skipped/);
  const done = await execute({ command: "move", argv: ["done", merged.id, "--override", "--json"], projectId, threadId: null });
  assert.equal(done.stage, "done");
  assert.equal(done.resolution, "done");
});
