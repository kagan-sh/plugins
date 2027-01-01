// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const github = await import("./github.js");
const store = await import("./store.js");
const threads = await import("./test/support/kagan-threads.js");
const processHost = await import("./test/support/kagan-process.js");
const host = await import("./test/support/kagan-host.js");
await store.ready();

async function project() {
  const id = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

test("a repository is normalized through gh and a bad shape is refused before it runs", async () => {
  processHost.state.handler = () => ({ exitCode: 0, stdout: "owner/name\n", stderr: "" });
  assert.equal(await github.normalizeRepo("owner/name"), "owner/name");
  assert.equal(await github.normalizeRepo("https://github.com/owner/name"), "owner/name");
  await assert.rejects(() => github.normalizeRepo("not a repo"), /owner\/name/);
  processHost.state.handler = null;
});

test("an imported issue copies its body, comments and source, once per project", async () => {
  const projectId = await project();
  processHost.state.handler = (program, args) => {
    if (args[0] === "issue") return { exitCode: 0, stdout: JSON.stringify({ title: "Issue", body: "Body", url: "https://example.test/1", comments: [{ body: "A comment", author: { login: "octo" } }] }), stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "unexpected" };
  };
  const t = await github.importIssue(projectId, "owner/name", 1, { proposed: true });
  assert.equal(t.proposed, true);
  assert.equal(t.kind, null);
  assert.match(t.description, /Copy of https:\/\/example.test\/1/);
  await assert.rejects(() => github.importIssue(projectId, "owner/name", 1), /already on this board/);
  processHost.state.handler = null;
});

test("a pull request pulse maps state and checks, and reports a failed read", async () => {
  const projectId = await project();
  await store.linkRepo(projectId, "owner/name");
  const t = await store.createTicket({ projectId, title: "PR", kind: "task" });
  processHost.state.handler = () => ({ exitCode: 0, stdout: JSON.stringify([{ number: 3, title: "PR", url: "https://example.test/pr/3", state: "OPEN", isDraft: true, mergedAt: null, reviewDecision: "APPROVED", statusCheckRollup: [{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS" }] }]), stderr: "" });
  let pulse = await github.pullRequests(t);
  assert.equal(pulse.error, null);
  assert.equal(pulse.pulls[0].isDraft, true);
  assert.deepEqual(pulse.pulls[0].checks, { passed: 1, failed: 0, pending: 1 });
  processHost.state.handler = () => ({ exitCode: 1, stdout: "", stderr: "auth needed" });
  const second = await store.createTicket({ projectId, title: "PR two", kind: "task" });
  pulse = await github.pullRequests({ ...second, environmentId: null });
  assert.match(pulse.error, /auth needed/);
  processHost.state.handler = null;
});

test("an auto-linked remote is linked once and a manual unlink is respected", async () => {
  const projectId = await project();
  const record = threads.state.projects.find(item => item.id === projectId);
  record.gitRemoteUrl = "git@github.com:owner/name.git";
  processHost.state.handler = () => ({ exitCode: 0, stdout: "owner/name\n", stderr: "" });
  host.state.values.autoLinkRemote = true;
  await github.maybeAutoLink(projectId);
  assert.deepEqual(await store.listRepos(projectId), ["owner/name"]);
  await store.unlinkRepo(projectId, "owner/name");
  await github.maybeAutoLink(projectId);
  assert.deepEqual(await store.listRepos(projectId), []);
  host.state.values.autoLinkRemote = false;
  processHost.state.handler = null;
});

test("matchTicketPull matches by prNumber, head branch, or ticket reference deterministically", () => {
  const pulls = [
    {
      repo: "owner/repo", number: 401, title: "Old closed PR", url: "https://github.com/owner/repo/pull/401",
      state: "CLOSED", isDraft: false, headRefName: "kanban/12", body: "", updatedAt: 100, mergedAt: null,
      reviewDecision: "", checks: { total: 0, passed: 0, pending: 0, failed: 0, skipped: 0, items: [] },
    },
    {
      repo: "owner/repo", number: 402, title: "Active PR", url: "https://github.com/owner/repo/pull/402",
      state: "OPEN", isDraft: false, headRefName: "kanban/12-pr-ci", body: "", updatedAt: 200, mergedAt: null,
      reviewDecision: "", checks: { total: 0, passed: 0, pending: 0, failed: 0, skipped: 0, items: [] },
    },
    {
      repo: "owner/repo", number: 465, title: "Explicit PR", url: "https://github.com/owner/repo/pull/465",
      state: "OPEN", isDraft: true, headRefName: "feat/other", body: "Implements ticket #99 (tkt_abc_123)", updatedAt: 300, mergedAt: null,
      reviewDecision: "", checks: { total: 0, passed: 0, pending: 0, failed: 0, skipped: 0, items: [] },
    },
  ];
  // Explicit prNumber wins over branch match.
  assert.equal(github.matchTicketPull({ id: "tkt_1", number: 12, prNumber: 465 }, pulls)?.number, 465);
  // Branch match prefers OPEN over CLOSED.
  assert.equal(github.matchTicketPull({ id: "tkt_1", number: 12, prNumber: null }, pulls)?.number, 402);
  // Ticket ID or ticket #N reference matches when branch does not.
  assert.equal(github.matchTicketPull({ id: "tkt_abc_123", number: 5, prNumber: null }, pulls)?.number, 465);
  assert.equal(github.matchTicketPull({ id: "tkt_other", number: 99, prNumber: null }, pulls)?.number, 465);
  // No false match on partial ticket number (#9 vs #99).
  assert.equal(github.matchTicketPull({ id: "tkt_other", number: 9, prNumber: null }, pulls), null);
});

test("project PR cache refreshes in background, touches store on change, and falls back safely on gh errors", async (t) => {
  const projectId = await project();
  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.state.handler = null;
  });

  // Safe failure fallback when gh is unavailable/unauthenticated.
  processHost.state.handler = () => ({ exitCode: 1, stdout: "", stderr: "gh auth required" });
  const beforeFail = store.currentGeneration();
  const initial = github.getCachedProjectPulls(projectId, ["owner/repo"]);
  assert.deepEqual(initial, [], "returns empty array synchronously without blocking");
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(store.currentGeneration(), beforeFail, "failed gh read does not churn store");

  // Clear and seed a successful pending check rollup.
  github.clearProjectPullCache(projectId);
  processHost.state.handler = () => ({
    exitCode: 0,
    stdout: JSON.stringify([{
      number: 465,
      title: "Add CI progress",
      url: "https://github.com/owner/repo/pull/465",
      state: "OPEN",
      isDraft: false,
      headRefName: "kanban/23",
      body: "",
      updatedAt: "2027-01-01T12:00:00Z",
      mergedAt: null,
      reviewDecision: "",
      statusCheckRollup: [
        { name: "typecheck", conclusion: "SUCCESS" },
        { name: "unit", conclusion: "SUCCESS" },
        { name: "e2e", status: "IN_PROGRESS", conclusion: "" },
      ],
    }]),
    stderr: "",
  });

  const beforeRefresh = store.currentGeneration();
  const refreshed = await github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });
  assert.equal(refreshed.length, 1);
  assert.equal(refreshed[0].number, 465);
  assert.deepEqual(refreshed[0].checks, {
    total: 3,
    passed: 2,
    pending: 1,
    failed: 0,
    skipped: 0,
    items: [
      { name: "typecheck", state: "passed" },
      { name: "unit", state: "passed" },
      { name: "e2e", state: "pending" },
    ],
  });
  assert.equal(store.currentGeneration(), beforeRefresh + 1, "changed PR rollup calls store.touch()");

  // Identical subsequent refresh does not call store.touch() again.
  await github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });
  assert.equal(store.currentGeneration(), beforeRefresh + 1, "unchanged PR rollup does not churn store");
});

test("invalidateProjectPulls enforces cooldown and ERROR_PULL_BACKOFF_MS", async (t) => {
  const projectId = await project();
  let calls = 0;
  t.after(() => {
    github.clearProjectPullCache();
    processHost.state.handler = null;
  });

  processHost.state.handler = () => {
    calls += 1;
    return { exitCode: 0, stdout: "[]", stderr: "" };
  };
  await github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });
  assert.equal(calls, 1);

  // Within cooldown window, invalidateProjectPulls is a no-op.
  github.invalidateProjectPulls(projectId, { cooldownMs: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1, "cooldown prevents hammering gh");

  // Once cooldown is 0, invalidateProjectPulls refreshes.
  github.invalidateProjectPulls(projectId, { cooldownMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 2);

  // After a gh error, ERROR_PULL_BACKOFF_MS blocks invalidateProjectPulls even when cooldownMs is 0.
  processHost.state.handler = () => {
    calls += 1;
    return { exitCode: 1, stdout: "", stderr: "rate limited" };
  };
  await github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });
  assert.equal(calls, 3);
  assert.equal(github.projectPullState(projectId).consecutiveErrors, 1);

  github.invalidateProjectPulls(projectId, { cooldownMs: 0, errorBackoffMs: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 3, "error backoff prevents invalidateProjectPulls from bypassing backoff");
});

test("stopPullPolling prevents in-flight refresh and later invalidations from re-arming timers until board resumes", async (t) => {
  const projectId = await project();
  let calls = 0;
  /** @type {(() => void) | null} */
  let releaseGh = null;
  t.after(() => {
    github.clearProjectPullCache();
    processHost.state.handler = null;
  });

  const pendingPayload = JSON.stringify([{
    number: 500,
    title: "Pending",
    url: "https://github.com/owner/repo/pull/500",
    state: "OPEN",
    isDraft: false,
    headRefName: "kanban/1",
    body: "",
    updatedAt: "2027-01-01T12:00:00Z",
    mergedAt: null,
    reviewDecision: "",
    statusCheckRollup: [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }],
  }]);

  // Simulate an in-flight gh call that resolves AFTER stopPullPolling() (panel.closed).
  processHost.state.handler = () => {
    calls += 1;
    return new Promise((resolve) => {
      releaseGh = () => resolve({ exitCode: 0, stdout: pendingPayload, stderr: "" });
    });
  };

  const inFlight = github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(releaseGh, "gh call is in flight");

  // Panel closes while refresh is in flight.
  github.stopPullPolling();
  releaseGh();
  await inFlight;

  assert.equal(github.projectPullState(projectId).hasTimer, false, "in-flight refresh resolving after stopPullPolling must not re-arm timer");
  assert.equal(github.projectPullState(projectId).pollingActive, false);

  // Subsequent invalidations while closed must not call gh or re-arm timer.
  processHost.state.handler = () => {
    calls += 1;
    return { exitCode: 0, stdout: pendingPayload, stderr: "" };
  };
  github.invalidateProjectPulls(projectId, { cooldownMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1, "invalidateProjectPulls does not fire while polling is stopped");
  assert.equal(github.projectPullState(projectId).hasTimer, false);

  // Re-opening the board calls getCachedProjectPulls, which re-enables polling.
  const realNow = Date.now;
  Date.now = () => realNow() + 120_000;
  try {
    github.getCachedProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 15));
  } finally {
    Date.now = realNow;
  }
  assert.equal(calls, 2);
  assert.equal(github.projectPullState(projectId).pollingActive, true);
  assert.equal(github.projectPullState(projectId).hasTimer, true);
});
