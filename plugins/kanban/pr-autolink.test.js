// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { run } = await import("kagan/database");
const store = await import("./store.js");
const boardData = await import("./board-data.js");
const github = await import("./github.js");
const gates = await import("./gates.js");
const worktree = await import("./worktree.js");
const reconciler = await import("./reconciler.js");
const mode = await import("./mode.js");
const telemetry = await import("./telemetry.js");
const threads = await import("./test/support/kagan-threads.js");
const processHost = await import("./test/support/kagan-process.js");
await store.ready();

const uid = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;

function project() {
  const id = uid("prj");
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

function worktreeEnvironment(projectId, branch, path = `/tmp/${uid("wt")}`) {
  const id = uid("env");
  threads.state.environments.set(id, { id, projectId, path, status: "ready", provider: "worktree", branch, baseBranch: "origin/main" });
  return id;
}

function pullPayload(number, headRefName, rollup = [{ name: "ci", conclusion: "SUCCESS" }]) {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/owner/repo/pull/${number}`,
    state: "OPEN",
    isDraft: false,
    headRefName,
    body: "",
    updatedAt: "2027-01-01T12:00:00Z",
    mergedAt: null,
    reviewDecision: "",
    statusCheckRollup: rollup,
  };
}

test("matchTicketPull honors an explicit worktree branch over the canonical kanban branch", () => {
  /** @type {any[]} */
  const pulls = [
    {
      repo: "owner/repo", number: 601, title: "Feature branch PR", url: "https://github.com/owner/repo/pull/601",
      state: "OPEN", isDraft: false, headRefName: "feat/board-branch", body: "", updatedAt: 200, mergedAt: null,
      reviewDecision: "", checks: { total: 0, passed: 0, pending: 0, failed: 0, skipped: 0, items: [] },
    },
  ];
  assert.equal(github.matchTicketPull({ id: "tkt_branch", number: 44, prNumber: null }, pulls, "feat/board-branch")?.number, 601);
  assert.equal(github.matchTicketPull({ id: "tkt_branch", number: 44, prNumber: null }, pulls, "feat/other"), null);
});

test("compact board and detail match PRs from the ticket worktree or linked thread branch", async (t) => {
  const projectId = project();
  await store.linkRepo(projectId, "owner/repo");
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.reset();
  });

  const directEnv = worktreeEnvironment(projectId, "feat/direct-board");
  const direct = await store.createTicket({ projectId, title: "Direct worktree", kind: "task", stage: "in-progress" });
  await run("UPDATE ticket SET environment_id = ? WHERE id = ?", [directEnv, direct.id]);

  const threadEnv = worktreeEnvironment(projectId, "feat/thread-board");
  const threaded = await store.createTicket({ projectId, title: "Thread worktree", kind: "task", stage: "in-progress" });
  threads.addThread("thr_branch_board", { projectId, environmentId: threadEnv, status: "idle" });
  await store.attach(threaded.id, "thr_branch_board", null, "writer");

  processHost.state.handler = (program, args) => {
    if (program !== "gh" || args[0] !== "pr" || args[1] !== "list") return { exitCode: 1, stdout: "", stderr: "unexpected" };
    return {
      exitCode: 0,
      stdout: JSON.stringify([
        pullPayload(610, "feat/direct-board"),
        pullPayload(611, "feat/thread-board"),
      ]),
      stderr: "",
    };
  };
  await github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });

  const compact = await boardData.board([projectId], { compact: true });
  /** @type {any} */
  const directCard = compact.tickets.find((item) => item.id === direct.id);
  /** @type {any} */
  const threadedCard = compact.tickets.find((item) => item.id === threaded.id);
  assert.equal(directCard.pr?.number, 610);
  assert.equal(threadedCard.pr?.number, 611);

  const directDetail = await boardData.detail(direct.id);
  const threadedDetail = await boardData.detail(threaded.id);
  assert.equal(directDetail.pr?.number, 610);
  assert.equal(threadedDetail.pr?.number, 611);
});

test("moving in-progress to review persists a cached branch PR and keeps it after writer archival", async (t) => {
  const projectId = project();
  await store.linkRepo(projectId, "owner/repo");
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.reset();
  });

  processHost.state.handler = (program, args) => {
    if (program === "git" && args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
    if (program !== "gh" || args[0] !== "pr" || args[1] !== "list") return { exitCode: 1, stdout: "", stderr: "unexpected" };
    return { exitCode: 0, stdout: JSON.stringify([pullPayload(701, "feat/autolink-cache")]), stderr: "" };
  };
  await github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });

  const envId = worktreeEnvironment(projectId, "feat/autolink-cache");
  const ticket = await store.createTicket({ projectId, title: "Autolink cache", kind: "task", stage: "in-progress" });
  await run("UPDATE ticket SET environment_id = ? WHERE id = ?", [envId, ticket.id]);
  threads.addThread("thr_autolink_writer", { projectId, environmentId: envId, status: "active" });
  await store.attach(ticket.id, "thr_autolink_writer", null, "writer");

  const moved = await store.moveTicket(ticket.id, "review");
  assert.equal(moved.stage, "review");
  assert.equal(moved.prNumber, 701);
  assert.equal((await store.ticketRow(ticket.id)).prNumber, 701);
  assert.equal(threads.state.threads.get("thr_autolink_writer").archivedAt, 1, "writer is archived on review");
  const detail = await boardData.detail(ticket.id);
  assert.equal(detail.prNumber, 701);
  assert.equal(detail.pr?.number, 701, "the persisted link still drives PR display after archival");
});

test("moving in-progress to review does not overwrite an explicit pr_number", async (t) => {
  const projectId = project();
  await store.linkRepo(projectId, "owner/repo");
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.reset();
  });
  processHost.state.handler = (program, args) => {
    if (program === "git" && args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "gh should not be called" };
  };
  const envId = worktreeEnvironment(projectId, "feat/explicit-pr");
  const ticket = await store.createTicket({ projectId, title: "Explicit PR", kind: "task", stage: "in-progress" });
  await run("UPDATE ticket SET environment_id = ?, pr_number = ? WHERE id = ?", [envId, 900, ticket.id]);

  const moved = await store.moveTicket(ticket.id, "review");
  assert.equal(moved.prNumber, 900);
  assert.equal(processHost.state.calls.filter((call) => call.program === "gh").length, 0);
});

test("moving in-progress to review falls back to gh pr list --head and degrades when gh fails", async (t) => {
  const projectId = project();
  await store.linkRepo(projectId, "owner/repo");
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.reset();
  });

  processHost.reset();
  processHost.state.handler = (program, args, options) => {
    if (program === "gh" && args[0] === "pr" && args[1] === "list" && args.includes("--head")) {
      return { exitCode: 0, stdout: JSON.stringify([pullPayload(702, "feat/autolink-gh")]), stderr: "" };
    }
    if (program === "git" && args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
    if (program === "git") return { exitCode: 1, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "unexpected" };
  };
  const envId = worktreeEnvironment(projectId, "feat/autolink-gh");
  const ticket = await store.createTicket({ projectId, title: "Autolink gh", kind: "task", stage: "in-progress" });
  await run("UPDATE ticket SET environment_id = ? WHERE id = ?", [envId, ticket.id]);

  const moved = await store.moveTicket(ticket.id, "review");
  assert.equal(moved.prNumber, 702);
  const lookup = processHost.state.calls.find((call) => call.program === "gh" && call.args.includes("--head"));
  assert.ok(lookup, "gh pr list --head was called");
  assert.equal(lookup.args[lookup.args.indexOf("--head") + 1], "feat/autolink-gh");
  assert.equal(lookup.args[lookup.args.indexOf("--repo") + 1], "owner/repo");

  const offlineProject = project();
  await store.linkRepo(offlineProject, "owner/repo");
  const offlineEnv = worktreeEnvironment(offlineProject, "feat/gh-down");
  const offline = await store.createTicket({ projectId: offlineProject, title: "Offline gh", kind: "task", stage: "in-progress" });
  await run("UPDATE ticket SET environment_id = ? WHERE id = ?", [offlineEnv, offline.id]);
  processHost.state.handler = (program, args) => {
    if (program === "git" && args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "network down" };
  };
  const offlineMoved = await store.moveTicket(offline.id, "review");
  assert.equal(offlineMoved.stage, "review", "gh failure never blocks the transition");
  assert.equal((await store.ticketRow(offline.id)).prNumber, null);
});

test("pr-linked is an optional gate that fails clearly without a PR and passes a linked or matched PR", async (t) => {
  assert.deepEqual(gates.normalizeGateConfig({ "in-progress->review": { prLinked: true } })["in-progress->review"].map((spec) => spec.type), ["pr-linked"]);
  assert.deepEqual(gates.normalizeGateConfig({ "review->done": { ciGreen: true } })["review->done"].map((spec) => spec.type), ["ci-green"]);

  const projectId = project();
  await store.linkRepo(projectId, "owner/repo");
  await store.setBoardRules(projectId, { gates: { "in-progress->review": ["pr-linked"] } });
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.reset();
  });
  processHost.reset();
  processHost.state.handler = (program, args) => {
    if (program === "gh" && args[0] === "pr" && args[1] === "list") return { exitCode: 0, stdout: "[]", stderr: "" };
    if (program === "git") return { exitCode: 1, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };

  const ticket = await store.createTicket({ projectId, title: "Needs PR", kind: "task", stage: "in-progress" });
  await assert.rejects(() => store.moveTicket(ticket.id, "review"), /No pull request is linked to ticket #/);
  assert.equal((await store.ticketRow(ticket.id)).stage, "in-progress");

  await store.setTicketPrNumber(ticket.id, 703);
  const moved = await store.moveTicket(ticket.id, "review");
  assert.equal(moved.stage, "review");
  assert.equal(moved.prNumber, 703);

  const matchedProject = project();
  await store.linkRepo(matchedProject, "owner/repo");
  await store.setBoardRules(matchedProject, { gates: { "in-progress->review": ["pr-linked"] } });
  const envId = worktreeEnvironment(matchedProject, "feat/pr-linked-match");
  processHost.state.handler = (program, args) => {
    if (program === "gh" && args[0] === "pr" && args[1] === "list") {
      return { exitCode: 0, stdout: JSON.stringify([pullPayload(704, "feat/pr-linked-match")]), stderr: "" };
    }
    if (program === "git") return { exitCode: 1, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  await github.refreshProjectPulls(matchedProject, ["owner/repo"], { pendingRefreshMs: 60_000 });
  const matched = await store.createTicket({ projectId: matchedProject, title: "Matched PR", kind: "task", stage: "in-progress" });
  await run("UPDATE ticket SET environment_id = ? WHERE id = ?", [envId, matched.id]);
  const movedMatched = await store.moveTicket(matched.id, "review");
  assert.equal(movedMatched.stage, "review");
  assert.equal(movedMatched.prNumber, 704);
});

test("ci-green gate blocks failing, pending and empty checks, then passes green cached checks", async (t) => {
  const projectId = project();
  await store.linkRepo(projectId, "owner/repo");
  await store.setBoardRules(projectId, { gates: { "review->done": ["ci-green"] } });
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.reset();
  });

  const ticket = await store.createTicket({ projectId, title: "CI gate", kind: "task", stage: "review" });
  await store.setTicketPrNumber(ticket.id, 801);

  async function seed(rollup) {
    processHost.state.handler = (program, args) => {
      if (program === "gh" && args[0] === "pr" && args[1] === "list") {
        return { exitCode: 0, stdout: JSON.stringify([pullPayload(801, "kanban/1", rollup)]), stderr: "" };
      }
      if (program === "git") return { exitCode: 1, stdout: "", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    await github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });
  }

  await seed([{ name: "ci", conclusion: "FAILURE" }]);
  await assert.rejects(() => store.moveTicket(ticket.id, "done"), /Pull request #801 has 1 failing check/);
  assert.equal((await store.ticketRow(ticket.id)).stage, "review");

  await seed([{ name: "ci", status: "IN_PROGRESS", conclusion: "" }]);
  await assert.rejects(() => store.moveTicket(ticket.id, "done"), /Pull request #801 has 1 pending check/);

  await seed([]);
  await assert.rejects(() => store.moveTicket(ticket.id, "done"), /Pull request #801 has no checks to verify/);

  await seed([
    { name: "typecheck", conclusion: "SUCCESS" },
    { name: "unit", conclusion: "NEUTRAL" },
  ]);
  const done = await store.moveTicket(ticket.id, "done");
  assert.equal(done.stage, "done");
});

test("ci-green falls back to gh pr list --head and fails clearly with no repository or PR", async (t) => {
  const projectId = project();
  await store.linkRepo(projectId, "owner/repo");
  await store.setBoardRules(projectId, { gates: { "review->done": ["ci-green"] } });
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.reset();
  });
  processHost.reset();

  const envId = worktreeEnvironment(projectId, "feat/ci-fallback");
  const ticket = await store.createTicket({ projectId, title: "CI fallback", kind: "task", stage: "review" });
  await run("UPDATE ticket SET environment_id = ?, pr_number = ? WHERE id = ?", [envId, 802, ticket.id]);
  let rollup = [{ name: "test", conclusion: "FAILURE" }];
  processHost.state.handler = (program, args) => {
    if (program === "gh" && args[0] === "pr" && args[1] === "list") {
      return { exitCode: 0, stdout: JSON.stringify([pullPayload(802, "feat/ci-fallback", rollup)]), stderr: "" };
    }
    if (program === "git") return { exitCode: 1, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };

  await assert.rejects(() => store.moveTicket(ticket.id, "done"), /Pull request #802 has 1 failing check/);
  const lookup = processHost.state.calls.find((call) => call.program === "gh" && call.args.includes("--head"));
  assert.ok(lookup, "gh pr list --head fallback ran");
  assert.equal(lookup.args[lookup.args.indexOf("--head") + 1], "feat/ci-fallback");

  rollup = [{ name: "test", conclusion: "SUCCESS" }];
  assert.equal((await store.moveTicket(ticket.id, "done")).stage, "done");

  const noRepoProject = project();
  await store.setBoardRules(noRepoProject, { gates: { "review->done": ["ci-green"] } });
  const noRepo = await store.createTicket({ projectId: noRepoProject, title: "No repo", kind: "task", stage: "review" });
  await assert.rejects(() => store.moveTicket(noRepo.id, "done"), /No GitHub repository is linked/);

  const noPrProject = project();
  await store.linkRepo(noPrProject, "owner/repo");
  await store.setBoardRules(noPrProject, { gates: { "review->done": ["ci-green"] } });
  processHost.state.handler = (program, args) => {
    if (program === "gh" && args[0] === "pr" && args[1] === "list") return { exitCode: 0, stdout: "[]", stderr: "" };
    if (program === "git") return { exitCode: 1, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  const noPr = await store.createTicket({ projectId: noPrProject, title: "No PR", kind: "task", stage: "review" });
  await assert.rejects(() => store.moveTicket(noPr.id, "done"), /No pull request is linked to ticket #/);
});

test("cold-cache ci-green fetches persisted pr_number directly despite a live reviewer branch", async (t) => {
  const projectId = project();
  await store.linkRepo(projectId, "owner/repo");
  await store.setBoardRules(projectId, { gates: { "review->done": ["ci-green"] } });
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.reset();
  });
  processHost.reset();

  const writerEnv = worktreeEnvironment(projectId, "feat/writer-ci");
  const reviewerEnv = worktreeEnvironment(projectId, "feat/reviewer-ci");
  const ticket = await store.createTicket({ projectId, title: "Cold cache CI", kind: "task", stage: "review" });
  await store.setTicketPrNumber(ticket.id, 803);
  threads.addThread("thr_cold_writer", { projectId, environmentId: writerEnv, status: "idle" });
  await store.attach(ticket.id, "thr_cold_writer", null, "writer");
  threads.addThread("thr_cold_reviewer", { projectId, environmentId: reviewerEnv, status: "active" });
  await store.attach(ticket.id, "thr_cold_reviewer", null, "reviewer");
  threads.state.threads.get("thr_cold_writer").archivedAt = 1;

  assert.equal(await worktree.ticketBranch(await store.ticketRow(ticket.id)), "feat/writer-ci", "writer branch outranks a live reviewer branch");
  assert.deepEqual(github.peekProjectPulls(projectId), [], "project PR cache starts cold");

  let rollup = [{ name: "ci", conclusion: "FAILURE" }];
  processHost.state.handler = (program, args) => {
    if (program === "gh" && args[0] === "pr" && args[1] === "view") {
      return { exitCode: 0, stdout: JSON.stringify(pullPayload(803, "feat/writer-ci", rollup)), stderr: "" };
    }
    if (program === "git" && args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "unexpected" };
  };

  await assert.rejects(() => store.moveTicket(ticket.id, "done"), /Pull request #803 has 1 failing check/);
  const viewCall = processHost.state.calls.find((call) => call.program === "gh" && call.args[0] === "pr" && call.args[1] === "view");
  assert.ok(viewCall, "gh pr view fetched the explicit PR number");
  assert.equal(viewCall.args[2], "803");
  assert.equal(viewCall.args[viewCall.args.indexOf("--repo") + 1], "owner/repo");
  assert.equal(processHost.state.calls.some((call) => call.program === "gh" && call.args[1] === "list"), false, "does not fall through to branch-only lookup");

  rollup = [{ name: "ci", conclusion: "SUCCESS" }];
  assert.equal((await store.moveTicket(ticket.id, "done")).stage, "done");
});

test("reconciler autolinks pr_number before evaluating the pr-linked gate", async (t) => {
  const projectId = project();
  await store.linkRepo(projectId, "owner/repo");
  await store.setBoardRules(projectId, { reconcile: true, gates: { "in-progress->review": ["pr-linked"] } });
  await mode.setMode(projectId, { mode: "auto" });
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.reset();
  });

  processHost.reset();
  processHost.state.handler = (program, args) => {
    if (program === "gh" && args[0] === "pr" && args[1] === "list") {
      return { exitCode: 0, stdout: JSON.stringify([pullPayload(705, "feat/reconcile-link")]), stderr: "" };
    }
    if (program === "git") return { exitCode: 1, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  await github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });

  const envId = worktreeEnvironment(projectId, "feat/reconcile-link");
  const ticket = await store.createTicket({ projectId, title: "Reconcile autolink", kind: "task" });
  await reconciler.reconcileProject(projectId);
  const admitted = await store.ticketRow(ticket.id);
  assert.equal(admitted.stage, "in-progress");
  const writer = threads.state.spawned.at(-1);
  assert.ok(writer, "writer spawned");
  await run("UPDATE ticket SET environment_id = ? WHERE id = ?", [envId, ticket.id]);

  await telemetry.recordTurnEvent(writer.id, "thread.turn.ended", { outcome: "completed" });
  await reconciler.reconcileProject(projectId);
  const reviewed = await store.ticketRow(ticket.id);
  assert.equal(reviewed.stage, "review");
  assert.equal(reviewed.prNumber, 705);
  assert.equal(threads.state.spawned.at(-1).options.metadata.role, "reviewer");
});
