// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { run } = await import("kagan/database");
const store = await import("./store.js");
const gates = await import("./gates.js");
const worktree = await import("./worktree.js");
const mode = await import("./mode.js");
const telemetry = await import("./telemetry.js");
const rollover = await import("./rollover.js");
const effects = await import("./effects.js");
const threads = await import("./test/support/kagan-threads.js");
const proc = await import("./test/support/kagan-process.js");
const host = await import("./test/support/kagan-host.js");
const { execute } = await import("./cli.js");
await store.ready();

async function project() {
  const id = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

async function worktreeTicket(projectId, extra = {}) {
  const ticket = await store.createTicket({ projectId, title: "Worktree", kind: "task", ...extra });
  threads.state.environments.set("env_wt", { id: "env_wt", projectId, path: "/tmp/wt", status: "ready", provider: "worktree" });
  await run("UPDATE ticket SET environment_id = 'env_wt' WHERE id = ?", [ticket.id]);
  return store.ticketRow(ticket.id);
}

test("Done is locked, followup creates a Backlog child, and stage skips are refused", async () => {
  const projectId = await project();
  const t = await store.createTicket({ projectId, title: "Ship", kind: "task" });
  await assert.rejects(() => store.moveTicket(t.id, "review"), /Stages cannot be skipped/);
  await assert.rejects(() => store.moveTicket(t.id, "done"), /Stages cannot be skipped/);
  await store.moveTicket(t.id, "done", "wont-do");
  await assert.rejects(() => store.moveTicket(t.id, "in-progress"), /Done is locked/);
  await assert.rejects(() => store.moveTicket(t.id, "backlog"), /Done is locked/);
  const follow = await execute({ command: "ticket", argv: ["followup", t.id, "Follow up work", "--json"], projectId, threadId: null });
  assert.equal(follow.stage, "backlog");
  assert.equal(follow.parentId, t.id);
  assert.equal((await store.ticketRow(follow.id)).parentId, t.id);
});

test("review to backlog is refused, and in-progress to backlog needs a human or supervisor", async () => {
  const projectId = await project();
  const t = await store.createTicket({ projectId, title: "Back", kind: "task" });
  await store.moveTicket(t.id, "in-progress");
  await assert.rejects(() => store.moveTicket(t.id, "backlog", "done", { actorThreadId: "thr_worker" }), /Only a person or the project supervisor/);
  assert.equal((await store.moveTicket(t.id, "backlog", "done", { actorThreadId: null })).stage, "backlog");
  await store.moveTicket(t.id, "in-progress");
  await store.moveTicket(t.id, "review");
  await assert.rejects(() => store.moveTicket(t.id, "backlog"), /cannot move from Review back to Backlog/);
  await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: "thr_sup" });
  await store.moveTicket(t.id, "in-progress", "done", { actorThreadId: "thr_worker" });
  await assert.rejects(() => store.moveTicket(t.id, "backlog", "done", { actorThreadId: "thr_worker" }), /Only a person or the project supervisor/);
  await store.moveTicket(t.id, "backlog", "done", { actorThreadId: "thr_sup" });
  assert.equal((await store.ticketRow(t.id)).stage, "backlog");
});

test("single-active-writer invariant refuses a second active writer but exempts reviewers", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Writer", kind: "task" });
  threads.addThread("thr_writer_1", { projectId, status: "active" });
  await store.attach(ticket.id, "thr_writer_1");
  threads.addThread("thr_writer_2", { projectId, status: "active" });
  await assert.rejects(() => store.attach(ticket.id, "thr_writer_2"), /Single-active-writer/);
  threads.addThread("thr_reviewer_1", { projectId, status: "active" });
  await store.attach(ticket.id, "thr_reviewer_1", null, "reviewer");
  assert.equal(await store.threadRole("thr_reviewer_1"), "reviewer");
  const started = await import("./handoff.js");
  await assert.rejects(() => started.startThread(ticket.id, { persona: null, prompt: "go" }), /Single-active-writer/);
  const reviewer = await started.startThread(ticket.id, { persona: null, prompt: "review", role: "reviewer" });
  assert.equal(await store.threadRole(reviewer.id), "reviewer");
});

test("default transition gates are configured and project rules override them", async () => {
  const projectId = await project();
  const defaults = await gates.getGates(projectId);
  assert.deepEqual(defaults["backlog->in-progress"].map(g => g.type), ["ticket-shape"]);
  assert.deepEqual(defaults["in-progress->review"].map(g => g.type), ["clean-worktree", "unproven-completion"]);
  assert.deepEqual(defaults["review->in-progress"].map(g => g.type), ["max-fix-rounds"]);
  assert.deepEqual(defaults["review->done"].map(g => g.type), ["review-verdict", "unproven-completion", "acceptance-criteria-complete"]);
  assert.equal(defaults["in-progress->review"].some(g => g.type === "receipt"), false, "receipt is off by default");
  await store.setBoardRules(projectId, { gates: { "in-progress->review": ["unproven-completion"] } });
  const custom = await gates.getGates(projectId);
  assert.deepEqual(custom["in-progress->review"].map(g => g.type), ["unproven-completion"]);
  await assert.rejects(() => store.setBoardRules(projectId, { gates: { "in-progress->review": ["nonsense"] } }), /Unknown gate/);
  await assert.rejects(() => store.setBoardRules(projectId, { gates: { "bad->key": [] } }), /Unknown transition/);
});

test("clean-worktree refuses dirty work and passes a clean worktree", async () => {
  const projectId = await project();
  const ticket = await worktreeTicket(projectId);
  await store.moveTicket(ticket.id, "in-progress");
  await store.setBoardRules(projectId, { gates: { "in-progress->review": ["clean-worktree"] } });
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program === "git" && args[0] === "status" && args[1] === "--porcelain") return { exitCode: 0, stdout: " M a.js\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    await assert.rejects(() => store.moveTicket(ticket.id, "review"), /uncommitted changes/);
    proc.state.handler = (program, args) => {
      if (program === "git" && args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    assert.equal((await store.moveTicket(ticket.id, "review")).stage, "review");
  } finally { proc.reset(); }
});

test("a command gate runs through kagan/process and never a shell", async () => {
  const projectId = await project();
  const ticket = await worktreeTicket(projectId);
  await store.moveTicket(ticket.id, "in-progress");
  await store.setBoardRules(projectId, { gates: { "in-progress->review": [{ type: "command", command: "git status --porcelain" }] } });
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program === "git" && args.join(" ") === "status --porcelain") return { exitCode: 0, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    assert.equal((await store.moveTicket(ticket.id, "review")).stage, "review");
    assert.deepEqual(proc.state.calls.at(-1).args, ["status", "--porcelain"]);
  } finally { proc.reset(); }
  await store.moveTicket(ticket.id, "in-progress", "done", { override: true });
  await store.setBoardRules(projectId, { gates: { "in-progress->review": [] } });
  await store.moveTicket(ticket.id, "review");
  await store.setBoardRules(projectId, { gates: { "review->in-progress": [{ type: "command", program: "sh", args: ["-c", "echo hi"] }] } });
  proc.reset();
  proc.state.handler = () => { throw new Error("program sh is not granted for run"); };
  try {
    await assert.rejects(() => store.moveTicket(ticket.id, "in-progress"), /not granted/);
    assert.equal((await store.moveTicket(ticket.id, "in-progress", "done", { override: true })).stage, "in-progress");
    assert.equal(proc.state.calls.length, 0, "override bypasses the command gate without running a shell");
  } finally { proc.reset(); }
});

test("receipt path validation rejects unsafe paths", () => {
  for (const bad of ["/etc/passwd", "../x", "a/../b", "a\\b", "C:/x", "-flag", ".git/", "a//b", ""]) {
    assert.throws(() => worktree.validateReceiptPath(bad), /Receipt path/, bad);
  }
  assert.equal(worktree.validateReceiptPath(".git/verify.json"), ".git/verify.json");
  assert.equal(worktree.validateReceiptPath("evidence/verify.json"), "evidence/verify.json");
});

test("receipt gate reads through git grep, asserts PASSED and matches HEAD and merge-base", async () => {
  const projectId = await project();
  const ticket = await worktreeTicket(projectId);
  await store.moveTicket(ticket.id, "in-progress");
  await store.setBoardRules(projectId, { gates: { "in-progress->review": [{ type: "receipt", path: ".git/verify.json" }] } });
  let status = "PASSED";
  let head = "headsha";
  let base = "basesha";
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program !== "git") return { exitCode: 1, stdout: "", stderr: "" };
    if (args[0] === "rev-parse" && args[1] === "--git-dir") return { exitCode: 0, stdout: ".git\n", stderr: "" };
    if (args[0] === "-C" && args[1] === ".git" && args[2] === "grep") return { exitCode: 0, stdout: JSON.stringify({ base_sha: base, head_sha: head, status }), stderr: "" };
    if (args[0] === "rev-parse" && args[1] === "HEAD") return { exitCode: 0, stdout: "headsha\n", stderr: "" };
    if (args[0] === "merge-base" && args[1] === "origin/main") return { exitCode: 0, stdout: "basesha\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    assert.equal((await store.moveTicket(ticket.id, "review")).stage, "review");
    const grepCall = proc.state.calls.find(call => call.args.includes("grep"));
    assert.deepEqual(grepCall.args.slice(0, 8), ["-C", ".git", "grep", "--no-index", "--no-color", "-h", "", "--"]);
    status = "FAILED";
    await store.moveTicket(ticket.id, "in-progress", "done", { override: true });
    // override allows review->in-progress despite max fix rounds; receipt gate only sits on in-progress->review
    await assert.rejects(() => store.moveTicket(ticket.id, "review"), /receipt status/);
    status = "PASSED";
    head = "other";
    await assert.rejects(() => store.moveTicket(ticket.id, "review"), /head_sha/);
    head = "headsha";
    base = "other";
    await assert.rejects(() => store.moveTicket(ticket.id, "review"), /base_sha/);
    base = "basesha";
    assert.equal((await store.moveTicket(ticket.id, "review")).stage, "review");
  } finally { proc.reset(); }
});

test("max-fix-rounds increments fix_rounds, refuses at the cap with Needs you, and allows human override", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Fix", kind: "task", stage: "review", maxFixRounds: 2 });
  await store.moveTicket(ticket.id, "in-progress");
  assert.equal((await store.ticketRow(ticket.id)).fixRounds, 1);
  await store.moveTicket(ticket.id, "review");
  await store.moveTicket(ticket.id, "in-progress");
  assert.equal((await store.ticketRow(ticket.id)).fixRounds, 2);
  await store.moveTicket(ticket.id, "review");
  await assert.rejects(() => store.moveTicket(ticket.id, "in-progress", "done", { actorThreadId: "thr_worker", override: true }), /Needs you/);
  const blocked = await store.ticketRow(ticket.id);
  assert.match(blocked.blockedReason, /maximum fix rounds/);
  await assert.rejects(() => store.moveTicket(ticket.id, "in-progress"), /Needs you/);
  assert.equal((await store.moveTicket(ticket.id, "in-progress", "done", { override: true })).stage, "in-progress");
  assert.equal((await store.ticketRow(ticket.id)).fixRounds, 3);
});

test("unproven-completion requires evidence for checked acceptance criteria", async () => {
  const projectId = await project();
  const unproven = await store.createTicket({ projectId, title: "Story", kind: "story", stage: "in-progress", description: "## Acceptance criteria\n\n- [x] Done\n" });
  await assert.rejects(() => store.moveTicket(unproven.id, "review"), /concrete evidence/);
  const proven = await store.createTicket({ projectId, title: "Story 2", kind: "story", stage: "in-progress", description: "## Acceptance criteria\n\n- [x] Done in commit abc1234\n" });
  assert.equal((await store.moveTicket(proven.id, "review")).stage, "review");
  const evidenceComment = await store.createTicket({ projectId, title: "Story 3", kind: "story", stage: "in-progress", description: "## Acceptance criteria\n\n- [x] Feature works\n" });
  await store.addComment(evidenceComment.id, { body: "Verified: npm test passed 12/12" });
  assert.equal((await store.moveTicket(evidenceComment.id, "review")).stage, "review");
  assert.equal(gates.unprovenCompletion({ description: "## Acceptance criteria\n\n- [x] Works" }).length, 1);
});

test("acceptance-criteria-complete blocks unchecked criteria and skips wont-do and empty lists", async () => {
  const projectId = await project();
  await store.setBoardRules(projectId, { gates: { "review->done": ["acceptance-criteria-complete"] } });
  const unchecked = await store.createTicket({
    projectId, title: "Unchecked", kind: "task", stage: "review",
    description: "## Acceptance criteria\n\n- [x] Ready\n- [ ] Missing one\n- [ ] Missing two\n",
  });
  await assert.rejects(
    () => store.moveTicket(unchecked.id, "done"),
    /Unchecked acceptance criteria \(2 remaining\): "Missing one", "Missing two"/,
  );
  assert.equal(await gates.checkTransition(unchecked, "review", "done", { resolution: "wont-do" }), null);
  assert.equal((await store.moveTicket(unchecked.id, "done", "wont-do")).resolution, "wont-do");

  const checked = await store.createTicket({
    projectId, title: "Checked", kind: "task", stage: "review",
    description: "## Acceptance criteria\n\n- [x] Ready\n- [x] Also done\n",
  });
  assert.equal((await store.moveTicket(checked.id, "done")).stage, "done");

  const noCriteria = await store.createTicket({ projectId, title: "No criteria", kind: "task", stage: "review", description: "## Acceptance criteria\n\nNo items\n" });
  assert.equal((await store.moveTicket(noCriteria.id, "done")).stage, "done");

  const missingSection = await store.createTicket({ projectId, title: "No section", kind: "task", stage: "review" });
  assert.equal((await store.moveTicket(missingSection.id, "done")).stage, "done");

  await store.setBoardRules(projectId, { gates: { "review->done": [] } });
  const overridden = await store.createTicket({
    projectId, title: "Overridden", kind: "task", stage: "review",
    description: "## Acceptance criteria\n\n- [ ] Still open\n",
  });
  assert.equal((await store.moveTicket(overridden.id, "done")).stage, "done");
});

test("review-verdict needs an independent non-author APPROVE matching HEAD in a worktree", async () => {
  const projectId = await project();
  const ticket = await worktreeTicket(projectId, { stage: "review" });
  threads.addThread("thr_author", { projectId });
  await store.attach(ticket.id, "thr_author", null, "writer");
  threads.addThread("thr_rev", { projectId });
  await store.attach(ticket.id, "thr_rev", null, "reviewer");
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program !== "git") return { exitCode: 1, stdout: "", stderr: "" };
    if (args.join(" ") === "rev-parse --is-inside-work-tree") return { exitCode: 0, stdout: "true\n", stderr: "" };
    if (args.join(" ") === "branch --show-current") return { exitCode: 0, stdout: "kanban/1\n", stderr: "" };
    if (args.join(" ") === "rev-parse HEAD") return { exitCode: 0, stdout: "deadbeef\n", stderr: "" };
    if (args.join(" ") === "status --porcelain") return { exitCode: 0, stdout: "", stderr: "" };
    if (args.join(" ") === "log -1 --oneline") return { exitCode: 0, stdout: "deadbeef work\n", stderr: "" };
    if (args[0] === "merge-base") return { exitCode: 0, stdout: "base1234\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    await assert.rejects(() => store.moveTicket(ticket.id, "done"), /independent reviewer or human/);
    await store.recordVerdict(ticket.id, { verdict: "APPROVE", threadId: "thr_author", headSha: "deadbeef" });
    await assert.rejects(() => store.moveTicket(ticket.id, "done"), /independent reviewer or human/);
    await store.recordVerdict(ticket.id, { verdict: "APPROVE", threadId: "thr_rev", headSha: "wrongsha" });
    await assert.rejects(() => store.moveTicket(ticket.id, "done"), /independent reviewer or human/);
    await store.recordVerdict(ticket.id, { verdict: "APPROVE", threadId: "thr_rev", headSha: "deadbeef" });
    assert.equal((await store.moveTicket(ticket.id, "done")).stage, "done");
  } finally { proc.reset(); }
});

test("three consecutive identical blockers set blocked_reason while the first two only warn", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Blocked", kind: "task" });
  const one = await store.recordBlocker(ticket.id, "Tests fail on CI!");
  assert.equal(one.count, 1);
  assert.equal(one.blocked, false);
  assert.match(one.warning, /1 time/);
  assert.equal((await store.ticketRow(ticket.id)).blockedReason, null);
  const two = await store.recordBlocker(ticket.id, "  tests fail   on ci ");
  assert.equal(two.count, 2);
  assert.equal(two.blocked, false);
  assert.equal((await store.ticketRow(ticket.id)).blockedReason, null);
  const three = await store.recordBlocker(ticket.id, "Tests fail on CI");
  assert.equal(three.count, 3);
  assert.equal(three.blocked, true);
  assert.equal((await store.ticketRow(ticket.id)).blockedReason, "Tests fail on CI");
  const other = await store.recordBlocker(ticket.id, "A different obstacle");
  assert.equal(other.count, 1);
  assert.equal(other.blocked, false);
});

test("shared token budget accumulates across ticket threads and sends one wrap-up turn", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Budget", kind: "task", budgetTokens: 400 });
  threads.addThread("thr_b1", { projectId });
  threads.addThread("thr_b2", { projectId });
  await store.attach(ticket.id, "thr_b1");
  await store.attach(ticket.id, "thr_b2", null, "reviewer");
  await telemetry.recordUsage("thr_b1", { used: 100, size: 10000 });
  await telemetry.recordUsage("thr_b1", { used: 150, size: 10000 });
  await telemetry.recordUsage("thr_b2", { used: 200, size: 10000 });
  assert.equal((await store.ticketRow(ticket.id)).tokensUsed, 350);
  assert.equal((await store.ticketRow(ticket.id)).budgetLimited, false);
  await telemetry.recordUsage("thr_b2", { used: 250, size: 10000 });
  assert.equal((await store.ticketRow(ticket.id)).tokensUsed, 400);
  assert.equal((await store.ticketRow(ticket.id)).budgetLimited, true);
  await mode.setMode(projectId, { mode: "supervised" });
  threads.state.sendIfIdleCalls.length = 0;
  host.reset();
  const first = await rollover.evaluateRollover(ticket.id, "thr_b1");
  assert.equal(first.action, "budget-wrap-up");
  assert.equal(threads.state.sendIfIdleCalls.length, 1);
  assert.match(threads.state.sendIfIdleCalls[0].text, /token budget is exhausted/);
  const second = await rollover.evaluateRollover(ticket.id, "thr_b1");
  assert.equal(second.already, true);
  assert.equal(threads.state.sendIfIdleCalls.length, 1, "at most one wrap-up turn");
  const ledger = await effects.listEffects(ticket.id, "wrap-up");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].status, "done");
  await mode.setMode(projectId, { mode: "auto" });
  const handoff = await import("./handoff.js");
  await assert.rejects(() => handoff.startHandoff(ticket.id, { auto: true, sourceThreadIds: ["thr_b1"], persona: null }), /Token budget exhausted|budget/);
});

test("budget-exhausted ticket in manual mode skips autonomous wrap-up", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Manual budget", kind: "task", budgetTokens: 100 });
  threads.addThread("thr_manual_budget", { projectId });
  await store.attach(ticket.id, "thr_manual_budget");
  await telemetry.recordUsage("thr_manual_budget", { used: 150, size: 10000 });
  threads.state.sendIfIdleCalls.length = 0;
  const outcome = await rollover.evaluateRollover(ticket.id, "thr_manual_budget");
  assert.equal(outcome.action, "manual-mode");
  assert.equal(threads.state.sendIfIdleCalls.length, 0);
  assert.equal((await store.ticketRow(ticket.id)).budgetLimited, true);
  const ledger = await effects.listEffects(ticket.id, "wrap-up");
  assert.equal(ledger.length, 0);
});

test("reviewer verdict attribution survives attaching another reviewer and a stage transition", async () => {
  const projectId = await project();
  const ticket = await worktreeTicket(projectId, { stage: "review" });
  threads.addThread("thr_attr_rev1", { projectId });
  await store.attach(ticket.id, "thr_attr_rev1", null, "reviewer");
  threads.addThread("thr_attr_rev2", { projectId });
  await store.attach(ticket.id, "thr_attr_rev2", null, "reviewer");
  assert.equal(await store.threadRole("thr_attr_rev1"), "reviewer");
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program !== "git") return { exitCode: 1, stdout: "", stderr: "" };
    if (args.join(" ") === "rev-parse --is-inside-work-tree") return { exitCode: 0, stdout: "true\n", stderr: "" };
    if (args.join(" ") === "branch --show-current") return { exitCode: 0, stdout: "kanban/1\n", stderr: "" };
    if (args.join(" ") === "rev-parse HEAD") return { exitCode: 0, stdout: "deadbeef\n", stderr: "" };
    if (args.join(" ") === "status --porcelain") return { exitCode: 0, stdout: "", stderr: "" };
    if (args.join(" ") === "log -1 --oneline") return { exitCode: 0, stdout: "deadbeef work\n", stderr: "" };
    if (args[0] === "merge-base") return { exitCode: 0, stdout: "base1234\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    await store.recordVerdict(ticket.id, { verdict: "APPROVE", threadId: "thr_attr_rev1", headSha: "deadbeef" });
    await store.moveTicket(ticket.id, "in-progress");
    assert.equal(threads.state.threads.get("thr_attr_rev1").archivedAt, 1);
    assert.equal(await store.threadRole("thr_attr_rev1"), "reviewer");
    await store.moveTicket(ticket.id, "review");
    assert.equal((await store.moveTicket(ticket.id, "done")).stage, "done");
  } finally { proc.reset(); }
});

test("evaluateTransition emits sequential progress with witnesses, durations and stops at the first failure", async () => {
  const projectId = await project();
  const ticket = await worktreeTicket(projectId, { stage: "in-progress" });
  await store.setBoardRules(projectId, {
    gates: {
      "in-progress->review": [
        { type: "command", program: "git", args: ["status", "--porcelain"] },
        { type: "command", program: "git", args: ["rev-parse", "HEAD"] },
      ],
    },
  });
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program === "git") return { exitCode: 0, stdout: args[0] === "rev-parse" ? "deadbeef\n" : "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    const passedEvents = [];
    const passed = await gates.evaluateTransition(ticket, "in-progress", "review", { onProgress: (event) => passedEvents.push(event) });
    assert.equal(passed.blocked, false);
    assert.deepEqual(passed.checks.map((check) => [check.gate, check.status]), [["command", "pass"], ["command", "pass"]]);
    for (const check of passed.checks) {
      assert.equal(typeof check.durationMs, "number");
      assert.ok(check.durationMs >= 0);
      assert.match(check.detail, /^Command git exited 0$/);
    }
    assert.deepEqual(passedEvents.map((event) => event.status), ["started", "passed", "started", "passed"]);
    assert.deepEqual(passedEvents.map((event) => event.gate), ["command", "command", "command", "command"]);
    assert.equal(passedEvents[1].detail, "Command git exited 0");
    assert.equal(typeof passedEvents[1].durationMs, "number");
    assert.deepEqual(passedEvents[0].checks.map((check) => check.status), ["running", "pending"]);
    assert.deepEqual(passedEvents[1].checks.map((check) => check.status), ["pass", "pending"]);
    assert.deepEqual(passedEvents[2].checks.map((check) => check.status), ["pass", "running"]);
    assert.deepEqual(passedEvents[3].checks.map((check) => check.status), ["pass", "pass"]);

    const failedEvents = [];
    proc.state.calls.length = 0;
    proc.state.handler = (program, args) => {
      if (program === "git" && args[0] === "status") return { exitCode: 1, stdout: "", stderr: "dirty tree" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const failed = await gates.evaluateTransition(ticket, "in-progress", "review", { onProgress: (event) => failedEvents.push(event) });
    assert.equal(failed.blocked, true);
    assert.match(failed.problem, /Command git exited 1: dirty tree/);
    assert.deepEqual(failed.checks.map((check) => [check.gate, check.status]), [["command", "fail"], ["command", "pending"]]);
    assert.equal(failed.checks[0].detail, failed.problem);
    assert.equal(typeof failed.checks[0].durationMs, "number");
    assert.deepEqual(failedEvents.map((event) => event.status), ["started", "failed"]);
    assert.equal(failedEvents[0].checks[1].status, "pending");
    assert.equal(proc.state.calls.some((call) => call.args[1] === "rev-parse"), false, "a failed run stops before the next check");
  } finally { proc.reset(); }
});

test("evaluateTransition witnesses a clean worktree and a matching receipt SHA", async () => {
  const projectId = await project();
  const ticket = await worktreeTicket(projectId, { stage: "in-progress" });
  await store.setBoardRules(projectId, { gates: { "in-progress->review": ["clean-worktree", { type: "receipt", path: ".git/verify.json" }] } });
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program !== "git") return { exitCode: 1, stdout: "", stderr: "" };
    if (args.join(" ") === "status --porcelain") return { exitCode: 0, stdout: "", stderr: "" };
    if (args[0] === "rev-parse" && args[1] === "--git-dir") return { exitCode: 0, stdout: ".git\n", stderr: "" };
    if (args[0] === "-C" && args[1] === ".git" && args[2] === "grep") return { exitCode: 0, stdout: JSON.stringify({ base_sha: "base1234", head_sha: "head5678", status: "PASSED" }), stderr: "" };
    if (args.join(" ") === "rev-parse HEAD") return { exitCode: 0, stdout: "head5678\n", stderr: "" };
    if (args[0] === "merge-base" && args[1] === "origin/main") return { exitCode: 0, stdout: "base1234\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    const result = await gates.evaluateTransition(ticket, "in-progress", "review");
    assert.equal(result.blocked, false);
    assert.equal(result.checks[0].detail, "git status clean");
    assert.match(result.checks[1].detail, /Receipt \.git\/verify\.json PASSED, SHA matches HEAD/);
    for (const check of result.checks) assert.equal(typeof check.durationMs, "number");
  } finally { proc.reset(); }
});

test("store.moveTicket streams live transition events over the separate transition channel", async () => {
  const changes = await import("./ticket-changes.js");
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Stream", kind: "task", stage: "in-progress" });
  await store.setBoardRules(projectId, { gates: { "in-progress->review": [] } });
  const transitions = [];
  const changesSeen = [];
  const offTransitions = changes.onTransition((event) => { transitions.push(event); });
  const offChanges = changes.onTicketChange((change) => { changesSeen.push(change); });
  try {
    const moved = await store.moveTicket(ticket.id, "review");
    assert.equal(moved.stage, "review");
    assert.ok(transitions.length >= 2);
    assert.equal(transitions[0].stage, "running");
    assert.equal(transitions.at(-1).stage, "passed");
    for (const field of ["ticketId", "projectId", "from", "to", "actor", "stage", "checks", "error", "startedAt", "updatedAt"]) {
      assert.ok(Object.hasOwn(transitions.at(-1), field), `transition carries ${field}`);
    }
    assert.equal(transitions.at(-1).ticketId, ticket.id);
    assert.equal(transitions.at(-1).projectId, projectId);
    assert.equal(transitions.at(-1).from, "in-progress");
    assert.equal(transitions.at(-1).to, "review");
    assert.equal(transitions.at(-1).error, "");
    assert.ok(transitions.at(-1).updatedAt >= transitions.at(-1).startedAt);
    assert.equal(changesSeen.some((change) => change.kind === "moved"), true);
    assert.equal(transitions.some((event) => event.kind === "moved"), false, "transition listeners only hear transitions");
    assert.equal(changesSeen.some((change) => Object.hasOwn(change, "startedAt")), false, "ticket listeners do not hear transitions");

    const blockedProject = await project();
    const blockedTicket = await store.createTicket({ projectId: blockedProject, title: "Blocked", kind: "story", description: "" });
    transitions.length = 0;
    await assert.rejects(() => store.moveTicket(blockedTicket.id, "in-progress"), /Acceptance criteria/);
    assert.equal(transitions.at(-1).stage, "blocked");
    assert.equal(transitions.at(-1).actor, "you");
    assert.match(transitions.at(-1).error, /Acceptance criteria/);
    assert.equal(transitions.at(-1).checks[0].status, "fail");
    assert.equal(transitions.at(-1).checks[0].detail, transitions.at(-1).error);
    assert.equal(typeof transitions.at(-1).checks[0].durationMs, "number");
  } finally {
    offTransitions();
    offChanges();
  }
});

test("a failed thread read ends the live move transition as blocked", async () => {
  const changes = await import("./ticket-changes.js");
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Read fail", kind: "task", stage: "review" });
  threads.addThread("thr_read_fail_transition", { projectId });
  await store.attach(ticket.id, "thr_read_fail_transition");
  await store.setBoardRules(projectId, { gates: { "review->done": [] } });
  const transitions = [];
  const off = changes.onTransition((event) => { if (event.ticketId === ticket.id) transitions.push(event); });
  threads.state.readError = new Error("database locked");
  try {
    await assert.rejects(() => store.moveTicket(ticket.id, "done"), /database locked/);
  } finally {
    threads.state.readError = null;
    off();
  }
  assert.equal(transitions[0].stage, "running");
  assert.equal(transitions.at(-1).stage, "blocked");
  assert.match(transitions.at(-1).error, /database locked/);
  assert.equal((await store.ticketRow(ticket.id)).stage, "review", "the ticket stays where it was");
});

test("transition and ticket change listeners are isolated and a throwing listener never breaks a write", async () => {
  const changes = await import("./ticket-changes.js");
  const heard = [];
  const offTransition = changes.onTransition(() => { throw new Error("observer failed"); });
  const offHeard = changes.onTransition((event) => { heard.push(event); });
  assert.doesNotThrow(() => changes.emitTransition({ ticketId: "tkt_isolation", stage: "running" }));
  assert.equal(heard.length, 1);
  offTransition();
  offHeard();
  changes.emitTransition({ ticketId: "tkt_isolation", stage: "passed" });
  assert.equal(heard.length, 1);
});

test("max-fix-rounds override is human-only even for the autonomous supervisor", async () => {
  const projectId = await project();
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: "thr_supervisor" });
  const ticket = await store.createTicket({ projectId, title: "Human cap", kind: "task", stage: "review", maxFixRounds: 2 });
  await store.moveTicket(ticket.id, "in-progress");
  await store.moveTicket(ticket.id, "review");
  await store.moveTicket(ticket.id, "in-progress");
  await store.moveTicket(ticket.id, "review");
  assert.equal((await store.ticketRow(ticket.id)).fixRounds, 2);
  await assert.rejects(
    () => execute({ command: "move", argv: ["in-progress", ticket.id, "--override", "--json"], projectId, threadId: "thr_supervisor" }),
    /Needs you: maximum fix rounds \(2\) reached\. Only a person can override with --override\./,
  );
  const blocked = await store.ticketRow(ticket.id);
  assert.equal(blocked.stage, "review");
  assert.match(blocked.blockedReason, /Only a person can override/);
  const human = await execute({ command: "move", argv: ["in-progress", ticket.id, "--override", "--json"], projectId, threadId: null });
  assert.equal(human.stage, "in-progress");
  assert.equal(human.fixRounds, 3);
});
