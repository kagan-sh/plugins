// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { run } = await import("kagan/database");
const store = await import("./store.js");
const stack = await import("./stack.js");
const threads = await import("./test/support/kagan-threads.js");
const proc = await import("./test/support/kagan-process.js");
const { execute } = await import("./cli.js");
await store.ready();

async function project() {
  const id = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

async function ticket(projectId, title = "Ticket", extra = {}) {
  return store.createTicket({ projectId, title, kind: "task", ...extra });
}

test("stack ancestry prefers explicit parent, falls back to one same-parent blocker, and rejects cycles", async () => {
  const projectId = await project();
  const parent = await ticket(projectId, "Parent");
  const a = await ticket(projectId, "A");
  const b = await ticket(projectId, "B");
  const c = await ticket(projectId, "C");
  await store.setParent(a.id, parent.id);
  await store.setParent(b.id, parent.id);
  await store.setParent(c.id, parent.id);
  await store.blockTicket(b.id, a.id);
  assert.equal(await stack.resolveStackParent(await store.ticketRow(b.id)), a.id);
  assert.deepEqual(await stack.stackChain(b.id), [a.id, b.id]);

  await stack.linkStack(b.id, { prNumber: 2, parentTicketId: c.id, baseBranch: "main" });
  const linked = await store.ticketRow(b.id);
  assert.equal(linked.prNumber, 2);
  assert.equal(linked.stackParentTicketId, c.id);
  assert.equal(linked.stackBaseBranch, "main");
  assert.equal(await stack.resolveStackParent(linked), c.id);
  assert.deepEqual(await stack.stackChain(b.id), [c.id, b.id]);

  const d = await ticket(projectId, "D");
  const e = await ticket(projectId, "E");
  await store.setParent(d.id, parent.id);
  await store.setParent(e.id, parent.id);
  await store.blockTicket(e.id, a.id);
  await store.blockTicket(e.id, d.id);
  assert.equal(await stack.resolveStackParent(await store.ticketRow(e.id)), null, "two matching blockers are ambiguous");

  const x = await ticket(projectId, "X");
  const y = await ticket(projectId, "Y");
  await stack.linkStack(y.id, { prNumber: 7, parentTicketId: x.id });
  await assert.rejects(() => stack.linkStack(x.id, { prNumber: 8, parentTicketId: y.id }), /Stack cycle/);
  await assert.rejects(() => stack.linkStack(x.id, { prNumber: 8, parentTicketId: x.id }), /own stack parent/);
  await assert.rejects(() => stack.linkStack(x.id, { prNumber: 0 }), /positive/);
  await assert.rejects(() => stack.linkStack(x.id, { prNumber: "nope" }), /positive/);
  const otherProject = await project();
  const foreign = await ticket(otherProject, "Foreign");
  await assert.rejects(() => stack.linkStack(x.id, { prNumber: 9, parentTicketId: foreign.id }), /same project/);
  await run("UPDATE ticket SET stack_parent_ticket_id = ? WHERE id = ?", [y.id, x.id]);
  await assert.rejects(() => stack.stackChain(x.id), /Stack cycle detected/);
});

test("patch-id uses two kagan/process calls and passes diff stdout through stdin without a shell", async () => {
  const diff = "diff --git a/a.js b/a.js\n+const x = 1;\n";
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program === "git" && args.join(" ") === "diff origin/main...HEAD") return { exitCode: 0, stdout: diff, stderr: "" };
    if (program === "git" && args.join(" ") === "patch-id --stable") return { exitCode: 0, stdout: "abcdef123456 999999999999\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "unexpected" };
  };
  try {
    const id = await stack.computePatchId({ cwd: "/tmp/wt", base: "origin/main", head: "HEAD" });
    assert.equal(id, "abcdef123456");
    assert.equal(proc.state.calls.length, 2);
    assert.equal(proc.state.calls[0].program, "git");
    assert.deepEqual(proc.state.calls[0].args, ["diff", "origin/main...HEAD"]);
    assert.equal(proc.state.calls[0].options.cwd, "/tmp/wt");
    assert.equal(proc.state.calls[1].program, "git");
    assert.deepEqual(proc.state.calls[1].args, ["patch-id", "--stable"]);
    assert.equal(proc.state.calls[1].options.cwd, "/tmp/wt");
    assert.equal(proc.state.calls[1].options.stdin, diff);
    assert.equal(proc.state.calls[1].stdin, diff);

    proc.state.handler = (program, args) => {
      if (program === "git" && args[0] === "diff") return { exitCode: 0, stdout: "  \n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    await assert.rejects(() => stack.computePatchId({ cwd: "/tmp/wt", base: "origin/main", head: "HEAD" }), /Empty diff/);

    proc.state.handler = () => ({ exitCode: 1, stdout: "", stderr: "bad base" });
    await assert.rejects(() => stack.computePatchId({ cwd: "/tmp/wt", base: "nope", head: "HEAD" }), /git diff.*bad base/);

    proc.state.handler = (program, args) => {
      if (args[0] === "diff") return { exitCode: 0, stdout: diff, stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "patch broke" };
    };
    await assert.rejects(() => stack.computePatchId({ cwd: "/tmp/wt", base: "origin/main", head: "HEAD" }), /patch-id.*patch broke/);

    proc.state.handler = (program, args) => {
      if (args[0] === "diff") return { exitCode: 0, stdout: diff, stderr: "" };
      return { exitCode: 0, stdout: "not-hex nonsense\n", stderr: "" };
    };
    await assert.rejects(() => stack.computePatchId({ cwd: "/tmp/wt", base: "origin/main", head: "HEAD" }), /no patch id/);
  } finally {
    proc.reset();
  }
});

test("patch-id verdict survives a restack with matching patch_id and goes stale when it changes", async () => {
  const projectId = await project();
  const t = await ticket(projectId, "Stacked");
  await stack.linkStack(t.id, { prNumber: 5, baseBranch: "origin/main" });
  const recorded = await stack.recordPrVerdict(t.id, { verdict: "pass", notes: "looks good", headSha: "sha1", patchId: "abc123", baseBranch: "origin/main" });
  assert.equal(recorded.verdict, "PASS");
  assert.equal(recorded.prNumber, 5);
  assert.equal(recorded.patchId, "abc123");
  assert.equal(recorded.notes, "looks good");
  assert.equal(recorded.stale, false);

  const preserved = await stack.prVerdictFreshness(t.id, { headSha: "sha2", patchId: "abc123" });
  assert.equal(preserved.preserved, true);
  assert.equal(preserved.stale, false);
  assert.equal(preserved.valid, true);

  const stale = await stack.prVerdictFreshness(t.id, { headSha: "sha2", patchId: "def456" });
  assert.equal(stale.preserved, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.staleReason, "patch-id-changed");
  assert.equal(stale.valid, false);

  const sameHeadChangedPatch = await stack.prVerdictFreshness(t.id, { headSha: "sha1", patchId: "def456" });
  assert.equal(sameHeadChangedPatch.preserved, false);
  assert.equal(sameHeadChangedPatch.stale, true);
  assert.equal(sameHeadChangedPatch.staleReason, "patch-id-changed");
  assert.equal(sameHeadChangedPatch.valid, false);

  const sameHeadNoPatch = await stack.prVerdictFreshness(t.id, { headSha: "sha1" });
  assert.equal(sameHeadNoPatch.preserved, true);
  assert.equal(sameHeadNoPatch.stale, false);
  assert.equal(sameHeadNoPatch.valid, true);

  const open = { state: "OPEN", mergedAt: null, baseRefName: "origin/main" };
  const freshStatus = await stack.stackStatus(projectId, {
    pullFor: () => open,
    headShaFor: () => "sha2",
    patchIdFor: () => "abc123",
  });
  const freshEntry = freshStatus.stacks[0].prs[0];
  assert.equal(freshEntry.headSha, "sha2");
  assert.equal(freshEntry.patchId, "abc123");
  assert.equal(freshEntry.preserved, true);
  assert.equal(freshEntry.stale, false);
  assert.equal(freshEntry.validVerdict, true);
  assert.equal(freshEntry.verdict, "PASS");
  assert.equal(freshStatus.stacks[0].ceiling, t.id);

  const staleStatus = await stack.stackStatus(projectId, {
    pullFor: () => open,
    headShaFor: () => "sha2",
    patchIdFor: () => "def456",
  });
  const staleEntry = staleStatus.stacks[0].prs[0];
  assert.equal(staleEntry.stale, true);
  assert.equal(staleEntry.staleReason, "patch-id-changed");
  assert.equal(staleEntry.validVerdict, false);
  assert.equal(staleEntry.preserved, false);
  assert.equal(staleStatus.stacks[0].ceiling, null);
});

test("record verdict computes patch-id through git and refuses author self-approval", async () => {
  const projectId = await project();
  const t = await ticket(projectId, "Author");
  proc.reset();
  const diff = "diff --git a/x b/x\n+x\n";
  proc.state.handler = (program, args) => {
    if (program !== "git") return { exitCode: 1, stdout: "", stderr: "" };
    if (args.join(" ") === "rev-parse HEAD") return { exitCode: 0, stdout: "sha-raw\n", stderr: "" };
    if (args.join(" ") === "diff origin/main...HEAD") return { exitCode: 0, stdout: diff, stderr: "" };
    if (args.join(" ") === "patch-id --stable") return { exitCode: 0, stdout: "feed01 commit\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    const recorded = await stack.recordPrVerdict(t.id, { verdict: "pass", base: "origin/main" });
    assert.equal(recorded.headSha, "sha-raw");
    assert.equal(recorded.patchId, "feed01");
    assert.equal(recorded.verifierRole, null);
    const patchCall = proc.state.calls.find(call => call.args[0] === "patch-id");
    assert.equal(patchCall.options.stdin, diff);
  } finally {
    proc.reset();
  }

  threads.addThread("thr_author_stack", { projectId, status: "idle" });
  await store.attach(t.id, "thr_author_stack", null, "writer");
  await assert.rejects(() => stack.recordPrVerdict(t.id, { verdict: "pass", headSha: "sha1", patchId: "p1", threadId: "thr_author_stack" }), /Self-approval refused/);
  await assert.rejects(() => stack.recordPrVerdict(t.id, { verdict: "pass-notes", headSha: "sha1", patchId: "p1", threadId: "thr_author_stack" }), /Self-approval refused/);
  const failed = await stack.recordPrVerdict(t.id, { verdict: "fail", notes: "not yet", headSha: "sha1", patchId: "p1", threadId: "thr_author_stack" });
  assert.equal(failed.verdict, "FAIL");

  threads.addThread("thr_reviewer_stack", { projectId, status: "idle" });
  await store.attach(t.id, "thr_reviewer_stack", null, "reviewer");
  const approved = await stack.recordPrVerdict(t.id, { verdict: "pass-notes", notes: "checked", headSha: "sha1", patchId: "p1", threadId: "thr_reviewer_stack" });
  assert.equal(approved.verdict, "PASS+NOTES");
  assert.equal(approved.verifierRole, "reviewer");
});

test("real merge confirmation requires state MERGED and mergedAt, never queue acceptance alone", async () => {
  proc.reset();
  try {
    /** @type {any} */
    let payload = { state: "OPEN", mergedAt: null, baseRefName: "main", mergeQueueEntry: { state: "QUEUED" } };
    proc.state.handler = () => ({ exitCode: 0, stdout: JSON.stringify(payload), stderr: "" });
    let pull = await stack.fetchPullRequest(7);
    assert.equal(pull.merged, false);
    assert.equal(pull.mergeQueueEntry.state, "QUEUED");
    assert.deepEqual(proc.state.calls.at(-1).args, ["pr", "view", "7", "--json", "state,mergedAt,baseRefName"]);

    payload = { state: "MERGED", mergedAt: null, baseRefName: "main" };
    pull = await stack.fetchPullRequest(7);
    assert.equal(pull.merged, false);

    payload = { state: "OPEN", mergedAt: "2026-01-01T00:00:00Z", baseRefName: "main" };
    pull = await stack.fetchPullRequest(7);
    assert.equal(pull.merged, false);

    payload = { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", baseRefName: "main" };
    pull = await stack.fetchPullRequest(7);
    assert.equal(pull.merged, true);
    assert.equal(stack.isReallyMerged(pull), true);
    assert.equal(stack.isReallyMerged({ state: "MERGED", mergedAt: "" }), false);
  } finally {
    proc.reset();
  }
});

function stackGitHandler(mergeByPr) {
  const diff = "diff --git a/f b/f\n+f\n";
  return (program, args) => {
    if (program === "gh" && args[0] === "pr" && args[1] === "view") {
      const number = Number(args[2]);
      const spec = mergeByPr[number] ?? { state: "OPEN", mergedAt: null };
      return { exitCode: 0, stdout: JSON.stringify({ state: spec.state, mergedAt: spec.mergedAt ?? null, baseRefName: "origin/main", mergeQueueEntry: spec.mergeQueueEntry ?? null }), stderr: "" };
    }
    if (program === "git" && args.join(" ") === "rev-parse HEAD") return { exitCode: 0, stdout: "sha1\n", stderr: "" };
    if (program === "git" && args[0] === "diff") return { exitCode: 0, stdout: diff, stderr: "" };
    if (program === "git" && args.join(" ") === "patch-id --stable") return { exitCode: 0, stdout: "ab01 commit\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
}

test("stack status walks bottom-up for a contiguous ceiling and move done refuses above it unless wont-do", async () => {
  const projectId = await project();
  await store.setBoardRules(projectId, { gates: { "review->done": [] } });
  const a = await ticket(projectId, "Bottom", { stage: "review" });
  const b = await ticket(projectId, "Middle", { stage: "review" });
  const c = await ticket(projectId, "Top", { stage: "review" });
  await stack.linkStack(a.id, { prNumber: 11, baseBranch: "origin/main" });
  await stack.linkStack(b.id, { prNumber: 12, parentTicketId: a.id, baseBranch: "origin/main" });
  await stack.linkStack(c.id, { prNumber: 13, parentTicketId: b.id, baseBranch: "origin/main" });
  for (const t of [a, b, c]) {
    await stack.recordPrVerdict(t.id, { verdict: "pass", headSha: "sha1", patchId: "ab01", baseBranch: "origin/main" });
  }
  proc.reset();
  proc.state.handler = stackGitHandler({ 11: { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z" }, 12: { state: "OPEN" }, 13: { state: "OPEN" } });
  try {
    const status = await stack.stackStatus(projectId);
    const stackItem = status.stacks[0];
    assert.deepEqual(stackItem.ticketIds, [a.id, b.id, c.id]);
    assert.deepEqual(stackItem.verifiedRun, [a.id, b.id, c.id]);
    assert.equal(stackItem.ceiling, c.id);
    assert.equal(stackItem.prs[0].merged, true);
    assert.equal(stackItem.prs[1].merged, false);
    assert.equal(stackItem.prs[0].headSha, "sha1");
    assert.equal(stackItem.prs[0].patchId, "ab01");
    assert.equal(stackItem.prs[0].preserved, true);
    assert.equal(stackItem.prs[0].stale, false);

    await assert.rejects(() => store.moveTicket(c.id, "done"), /lower stacked PR #12.*not merged/);
    const wont = await store.moveTicket(c.id, "done", "wont-do");
    assert.equal(wont.stage, "done");
    assert.equal(wont.resolution, "wont-do");
  } finally {
    proc.reset();
  }
});

test("ceiling stops at the first unverified unmerged PR and move done refuses unverified lower PRs", async () => {
  const projectId = await project();
  await store.setBoardRules(projectId, { gates: { "review->done": [] } });
  const a = await ticket(projectId, "Bottom unverified", { stage: "review" });
  const b = await ticket(projectId, "Top", { stage: "review" });
  await stack.linkStack(a.id, { prNumber: 21, baseBranch: "origin/main" });
  await stack.linkStack(b.id, { prNumber: 22, parentTicketId: a.id, baseBranch: "origin/main" });
  await stack.recordPrVerdict(b.id, { verdict: "pass", headSha: "sha1", patchId: "ab01", baseBranch: "origin/main" });
  proc.reset();
  proc.state.handler = stackGitHandler({ 21: { state: "OPEN" }, 22: { state: "OPEN" } });
  try {
    const status = await stack.stackStatus(projectId);
    const stackItem = status.stacks[0];
    assert.equal(stackItem.ceiling, null);
    assert.equal(stackItem.blockedAt, a.id);
    assert.equal(stackItem.prs[0].validVerdict, false);
    await assert.rejects(() => store.moveTicket(b.id, "done"), /lower stacked PR #21.*not merged/);

    proc.state.handler = stackGitHandler({ 21: { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z" }, 22: { state: "OPEN" } });
    const mergedUnverified = await stack.stackStatus(projectId);
    assert.equal(mergedUnverified.stacks[0].prs[0].merged, true);
    await assert.rejects(() => store.moveTicket(b.id, "done"), /lower stacked PR #21.*unverified/);

    await stack.recordPrVerdict(a.id, { verdict: "pass-notes", headSha: "sha1", patchId: "ab01", baseBranch: "origin/main" });
    const statusAgain = await stack.stackStatus(projectId);
    assert.equal(statusAgain.stacks[0].ceiling, b.id);
    const moved = await store.moveTicket(b.id, "done");
    assert.equal(moved.stage, "done");
  } finally {
    proc.reset();
  }
});

test("a plain blocked ticket with no PRs or stack links can still move to done", async () => {
  const projectId = await project();
  await store.setBoardRules(projectId, { gates: { "review->done": [] } });
  const blocker = await ticket(projectId, "Plain blocker", { stage: "review" });
  const blocked = await ticket(projectId, "Plain blocked", { stage: "review" });
  await store.blockTicket(blocked.id, blocker.id);
  assert.deepEqual(await stack.stackChain(blocked.id), [blocker.id, blocked.id]);
  assert.equal(await stack.stackCeilingProblem(await store.ticketRow(blocked.id)), null);
  const moved = await store.moveTicket(blocked.id, "done");
  assert.equal(moved.stage, "done");
});

test("stack link --parent-ticket none unlinks the parent through the CLI", async () => {
  const projectId = await project();
  const parent = await ticket(projectId, "Parent");
  const child = await ticket(projectId, "Child");
  await stack.linkStack(child.id, { prNumber: 31, parentTicketId: parent.id, baseBranch: "main" });
  const linked = await store.ticketRow(child.id);
  assert.equal(linked.stackParentTicketId, parent.id);
  const unlinked = await execute({ command: "stack", argv: ["link", child.id, "--parent-ticket", "none", "--json"], projectId, threadId: null });
  assert.equal(unlinked.stackParentTicketId, null);
  assert.equal(unlinked.prNumber, 31);
});
