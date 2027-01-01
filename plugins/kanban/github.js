// @ts-check
import { run } from "kagan/process";
import { log, settings } from "kagan/host";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import { checkCounts, checkRollup, compactCheckRollup } from "./checks.js";
import { ticketBranch } from "./worktree.js";

const cache = new Map();
const autoLinked = new Set();

async function gh(args) {
  const result = await run("gh", args, { timeoutMs: 30000 });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "GitHub lookup failed. Check gh auth status.");
  return result.stdout;
}
export async function normalizeRepo(input) {
  const match = /^(?:https:\/\/github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/?$/.exec(input.trim());
  if (!match) throw new Error("Give a repository as owner/name or an https GitHub URL");
  return (await gh(["repo", "view", match[1], "--json", "nameWithOwner", "-q", ".nameWithOwner"])).trim();
}
export async function maybeAutoLink(projectId) {
  if (settings().autoLinkRemote !== true || autoLinked.has(projectId)) return;
  const project = await threads.project(projectId);
  const match = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(project.gitRemoteUrl ?? "");
  if (match && await store.autoLinkAllowed(projectId, match[1])) await store.linkRepo(projectId, await normalizeRepo(match[1]));
  autoLinked.add(projectId);
}
/** @param {string} projectId @param {Record<string, string>} [options] */
export async function listIssues(projectId, options = {}) {
  const repos = await store.listRepos(projectId);
  const key = JSON.stringify([repos, options]);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < 60000) return cached.issues;
  const issues = [];
  const filters = [];
  for (const field of ["label", "assignee", "author"]) if (options[field]) filters.push(`--${field}`, options[field]);
  if (repos.length && options.query?.trim()) {
    const found = JSON.parse(await gh(["search", "issues", `${options.query.trim()} is:issue`, "--state", "open", ...repos.flatMap(repo => ["--repo", repo]), ...filters, "--limit", "50", "--json", "number,title,repository,url,labels,assignees,author"]));
    for (const issue of found) issues.push({ ...issue, repo: issue.repository.nameWithOwner });
  } else {
    const errors = [];
    for (const repo of repos) {
      try {
        const found = JSON.parse(await gh(["issue", "list", "--repo", repo, "--state", "open", ...filters, "--limit", "100", "--json", "number,title,url,labels,assignees,author"]));
        for (const issue of found) issues.push({ ...issue, repo });
      } catch (error) {
        errors.push(`${repo}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!issues.length && errors.length) throw new Error(errors.join("\n"));
    for (const error of errors) log("warn", `Couldn't list issues: ${error}`);
  }
  cache.clear();
  cache.set(key, { at: Date.now(), issues });
  return issues;
}
/** @param {{proposed?: boolean, actorThreadId?: string | null}} [options] */
export function importIssue(projectId, repo, number, options = {}) {
  return store.serial(async () => {
    await store.ready();
    if (!Number.isSafeInteger(number) || number < 1) throw new Error("Issue number must be a positive integer");
    if (await store.issueTicket(projectId, repo, number)) throw new Error("That issue is already on this board");
    const issue = JSON.parse(await gh(["issue", "view", String(number), "--repo", repo, "--json", "title,body,url,comments"]));
    const t = await store.createTicketInner({ projectId, title: String(issue.title).slice(0, 200), description: `${issue.body ?? ""}\n\n---\nCopy of ${issue.url}. Nothing syncs back to GitHub.`, issue: { repo, number, url: issue.url }, kind: null, proposed: Boolean(options.proposed), actorThreadId: options.actorThreadId ?? null });
    for (const comment of issue.comments ?? []) if (comment.body?.trim()) await store.addCommentInner(t.id, { body: comment.body, githubLogin: comment.author?.login ?? "unknown" });
    return t;
  });
}

const PULL_FIELDS = "number,title,url,state,isDraft,mergedAt,reviewDecision,statusCheckRollup";
const pullCache = new Map();

/** The branch the ticket's worktree uses, so a pull request can be matched to it. */
async function branchOf(ticket) {
  const branch = await ticketBranch(ticket);
  return branch || `kanban/${ticket.number}`;
}

/** Pull requests of the ticket's linked repos whose head is its branch. Read-only, through the person's gh login. */
export async function pullRequests(ticket) {
  const repos = await store.listRepos(ticket.projectId);
  if (!repos.length) return { pulls: [], error: null };
  const branch = await branchOf(ticket);
  const key = JSON.stringify([repos, branch]);
  const cached = pullCache.get(key);
  if (cached && Date.now() - cached.at < 60000) return { pulls: cached.pulls, error: cached.error };
  const pulls = [];
  const errors = [];
  for (const repo of repos) {
    let found;
    try {
      found = JSON.parse(await gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--limit", "10", "--json", PULL_FIELDS]));
    } catch (error) {
      errors.push(`${repo}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const pull of found) pulls.push({
      repo, number: pull.number, title: pull.title, url: pull.url, state: pull.state, isDraft: Boolean(pull.isDraft),
      mergedAt: pull.mergedAt ? Date.parse(pull.mergedAt) : null, reviewDecision: pull.reviewDecision ?? "",
      checks: checkCounts(pull.statusCheckRollup),
    });
  }
  const result = { pulls, error: errors.length ? errors.join("\n") : null };
  pullCache.set(key, { ...result, at: Date.now() });
  // Keep the cache small; a long-lived board must not grow it per branch.
  while (pullCache.size > 20) pullCache.delete(pullCache.keys().next().value);
  return result;
}

const BOARD_PULL_FIELDS = "number,title,url,state,isDraft,headRefName,body,updatedAt,mergedAt,reviewDecision,statusCheckRollup";
export const PENDING_PULL_REFRESH_MS = 15_000;
export const IDLE_PULL_REFRESH_MS = 60_000;
export const ERROR_PULL_BACKOFF_MS = 120_000;
export const MIN_INVALIDATE_COOLDOWN_MS = 10_000;

let globalPollingActive = true;
let globalPollingEpoch = 0;

/**
 * @typedef {{
 *   repo: string,
 *   number: number,
 *   title: string,
 *   url: string,
 *   state: string,
 *   isDraft: boolean,
 *   headRefName: string,
 *   body: string,
 *   updatedAt: number,
 *   mergedAt: number | null,
 *   reviewDecision: string,
 *   checks: import("./checks.js").CheckRollup,
 * }} ProjectPull
 */

/**
 * @typedef {{
 *   repos: string[],
 *   reposKey: string,
 *   pulls: ProjectPull[],
 *   digest: string,
 *   fetchedAt: number,
 *   inFlight: Promise<void> | null,
 *   timer: ReturnType<typeof setTimeout> | null,
 *   pollingActive: boolean,
 *   pollingEpoch: number,
 *   error: string | null,
 *   consecutiveErrors: number,
 * }} ProjectPullEntry
 */

/** @type {Map<string, ProjectPullEntry>} */
const projectPullCache = new Map();

/** @param {string} repo @param {any} pull @returns {ProjectPull} */
function normalizeProjectPull(repo, pull) {
  return {
    repo,
    number: Number(pull.number),
    title: String(pull.title ?? ""),
    url: String(pull.url ?? ""),
    state: String(pull.state ?? "OPEN").toUpperCase(),
    isDraft: Boolean(pull.isDraft),
    headRefName: String(pull.headRefName ?? ""),
    body: String(pull.body ?? ""),
    updatedAt: pull.updatedAt ? (Date.parse(pull.updatedAt) || 0) : 0,
    mergedAt: pull.mergedAt ? (Date.parse(pull.mergedAt) || null) : null,
    reviewDecision: String(pull.reviewDecision ?? ""),
    checks: checkRollup(pull.statusCheckRollup),
  };
}

/** @param {readonly ProjectPull[]} pulls */
function pullsDigest(pulls) {
  return JSON.stringify(pulls.map((pull) => [
    pull.repo, pull.number, pull.title, pull.url, pull.state, pull.isDraft,
    pull.headRefName, pull.mergedAt, pull.checks,
  ]));
}

/** @param {ProjectPull} pull */
export function compactPull(pull) {
  return {
    repo: pull.repo,
    number: pull.number,
    title: pull.title,
    url: pull.url,
    state: pull.state,
    isDraft: pull.isDraft,
    mergedAt: pull.mergedAt,
    checks: compactCheckRollup(pull.checks),
  };
}

/** @param {ProjectPull} pull */
export function detailPull(pull) {
  return {
    repo: pull.repo,
    number: pull.number,
    title: pull.title,
    url: pull.url,
    state: pull.state,
    isDraft: pull.isDraft,
    mergedAt: pull.mergedAt,
    reviewDecision: pull.reviewDecision,
    checks: pull.checks,
  };
}

/** @param {string} state */
function pullStateRank(state) {
  if (state === "OPEN") return 0;
  if (state === "MERGED") return 1;
  return 2;
}

/** @param {ProjectPull} a @param {ProjectPull} b */
function comparePulls(a, b) {
  return pullStateRank(a.state) - pullStateRank(b.state)
    || (b.updatedAt - a.updatedAt)
    || (b.number - a.number);
}

/** @param {string} text @param {number} ticketNumber */
function mentionsTicketNumber(text, ticketNumber) {
  if (!text) return false;
  const pattern = new RegExp(`(?:^|\\W)ticket\\s+#${ticketNumber}(?!\\d)`, "i");
  return pattern.test(text);
}

/**
 * Deterministically associate a ticket with the best matching PR from cached project pulls.
 * Priority: explicit `ticket.prNumber`, then branch name (`kanban/<n>`), then explicit ticket ID or `ticket #<n>` reference.
 * @param {{ id?: string, number: number, prNumber?: number | null }} ticket
 * @param {readonly ProjectPull[]} pulls
 * @param {string | null} [branch]
 * @returns {ProjectPull | null}
 */
export function matchTicketPull(ticket, pulls, branch = null) {
  if (!pulls || !pulls.length) return null;
  if (ticket.prNumber != null && Number.isFinite(Number(ticket.prNumber))) {
    const target = Number(ticket.prNumber);
    const byNumber = pulls.filter((pull) => pull.number === target);
    if (byNumber.length) return [...byNumber].sort(comparePulls)[0];
  }
  const canonical = `kanban/${ticket.number}`;
  const byBranch = pulls.filter((pull) => {
    const head = pull.headRefName;
    if (!head) return false;
    if (branch && head === branch) return true;
    return head === canonical || head.startsWith(`${canonical}-`) || head.startsWith(`${canonical}/`);
  });
  if (byBranch.length) return [...byBranch].sort(comparePulls)[0];

  const ticketId = ticket.id ? String(ticket.id) : "";
  const byRef = pulls.filter((pull) => {
    if (ticketId && (pull.title.includes(ticketId) || pull.body.includes(ticketId))) return true;
    return mentionsTicketNumber(pull.title, ticket.number) || mentionsTicketNumber(pull.body, ticket.number);
  });
  if (byRef.length) return [...byRef].sort(comparePulls)[0];
  return null;
}

/** Return the cached project pulls without starting a background refresh. @param {string} projectId */
export function peekProjectPulls(projectId) {
  return projectPullCache.get(projectId)?.pulls ?? [];
}

/** Best-effort `gh pr list --head` read for one branch across linked repos. */
async function fetchBranchPulls(repos, branch) {
  /** @type {ProjectPull[]} */
  const pulls = [];
  const errors = [];
  for (const repo of repos) {
    try {
      const raw = await gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--limit", "10", "--json", BOARD_PULL_FIELDS]);
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const pull of parsed) pulls.push(normalizeProjectPull(repo, pull));
      }
    } catch (error) {
      errors.push(`${repo}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { pulls, error: errors.length ? errors.join("\n") : null };
}

/** Best-effort `gh pr view` read for one explicit PR number across linked repos. */
async function fetchPullByNumber(repos, number) {
  const errors = [];
  for (const repo of repos) {
    try {
      const raw = await gh(["pr", "view", String(number), "--repo", repo, "--json", BOARD_PULL_FIELDS]);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { pull: normalizeProjectPull(repo, { ...parsed, number: Number(parsed.number ?? number) }), error: null };
      }
    } catch (error) {
      errors.push(`${repo}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { pull: null, error: errors.length ? errors.join("\n") : null };
}

/**
 * Resolve the pull request associated with a ticket: explicit prNumber or local branch match
 * against cached project pulls, then direct `gh pr view` for an explicit number or a
 * best-effort `gh pr list --head` branch fallback.
 * @param {{ id?: string, number: number, projectId: string, prNumber?: number | null }} ticket
 * @param {{ repos?: string[], branch?: string | null, allowNetwork?: boolean }} [options]
 * @returns {Promise<{ pull: ProjectPull | null, branch: string | null, repos: string[], error: string | null }>}
 */
export async function resolveTicketPull(ticket, options = {}) {
  const repos = options.repos ?? await store.listRepos(ticket.projectId);
  if (!repos.length) return { pull: null, branch: null, repos, error: null };
  const branch = options.branch !== undefined ? options.branch : await ticketBranch(ticket);
  const lookup = branch || `kanban/${ticket.number}`;
  const cached = peekProjectPulls(ticket.projectId);
  let pull = null;
  if (cached.length) {
    if (ticket.prNumber != null) pull = cached.find((item) => item.number === Number(ticket.prNumber)) ?? null;
    if (!pull) pull = matchTicketPull(ticket, cached, branch);
  }
  if (pull) return { pull, branch, repos, error: null };
  if (options.allowNetwork === false) return { pull: null, branch, repos, error: null };
  let directError = null;
  if (ticket.prNumber != null) {
    const direct = await fetchPullByNumber(repos, Number(ticket.prNumber));
    if (direct.pull) return { pull: direct.pull, branch, repos, error: null };
    directError = direct.error;
  }
  const fetched = await fetchBranchPulls(repos, lookup);
  if (ticket.prNumber != null) pull = fetched.pulls.find((item) => item.number === Number(ticket.prNumber)) ?? null;
  if (!pull && fetched.pulls.length) pull = matchTicketPull(ticket, fetched.pulls, lookup);
  const error = [directError, fetched.error].filter(Boolean).join("\n") || null;
  return { pull, branch, repos, error };
}

/**
 * Persist a ticket's pull request number when its worktree branch matches a PR.
 * Best effort: never blocks a transition when gh fails or no PR exists.
 * @param {{ id: string, number: number, projectId: string, prNumber?: number | null }} ticket
 * @returns {Promise<number | null>}
 */
export async function autolinkTicket(ticket) {
  try {
    if (!ticket || ticket.prNumber != null) return ticket?.prNumber ?? null;
    const repos = await store.listRepos(ticket.projectId);
    if (!repos.length) return null;
    const resolved = await resolveTicketPull(ticket, { repos });
    if (!resolved.pull) return null;
    await store.setTicketPrNumber(ticket.id, resolved.pull.number);
    return resolved.pull.number;
  } catch (error) {
    log("debug", `Couldn't auto-link PR for ticket ${ticket?.number ?? "?"}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** @param {readonly ProjectPull[]} pulls */
function hasPendingChecks(pulls) {
  return pulls.some((pull) => pull.state === "OPEN" && pull.checks.pending > 0);
}

/** @param {ProjectPullEntry} entry */
function clearEntryTimer(entry) {
  if (entry.timer != null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

/**
 * Fetch open/recent PRs for a project's linked repos and update the cache.
 * Never throws; calls `store.touch()` when PR/CI data changes and schedules a calm poll while checks are pending.
 * @param {string} projectId
 * @param {readonly string[]} repos
 * @param {{ pendingRefreshMs?: number }} [options]
 * @returns {Promise<ProjectPull[]>}
 */
export async function refreshProjectPulls(projectId, repos, options = {}) {
  const list = [...repos].filter(Boolean);
  const reposKey = JSON.stringify(list);
  let entry = projectPullCache.get(projectId);
  if (!list.length || settings().showPullRequests === false) {
    if (entry) {
      clearEntryTimer(entry);
      projectPullCache.delete(projectId);
    }
    return [];
  }
  if (!entry) {
    entry = {
      repos: list, reposKey, pulls: [], digest: "", fetchedAt: 0, inFlight: null, timer: null,
      pollingActive: globalPollingActive, pollingEpoch: 0, error: null, consecutiveErrors: 0,
    };
    projectPullCache.set(projectId, entry);
  } else {
    entry.repos = list;
    entry.reposKey = reposKey;
  }
  if (entry.inFlight) {
    await entry.inFlight;
    return entry.pulls;
  }
  clearEntryTimer(entry);
  const activeEntry = entry;
  const startGlobalEpoch = globalPollingEpoch;
  const startEntryEpoch = activeEntry.pollingEpoch;
  const pendingMs = options.pendingRefreshMs ?? PENDING_PULL_REFRESH_MS;
  activeEntry.inFlight = (async () => {
    /** @type {ProjectPull[]} */
    const nextPulls = [];
    const errors = [];
    for (const repo of list) {
      try {
        const raw = await gh(["pr", "list", "--repo", repo, "--state", "all", "--limit", "40", "--json", BOARD_PULL_FIELDS]);
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const pull of parsed) nextPulls.push(normalizeProjectPull(repo, pull));
        }
      } catch (error) {
        errors.push(`${repo}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (projectPullCache.get(projectId) !== activeEntry) return;
    activeEntry.fetchedAt = Date.now();
    if (!nextPulls.length && errors.length === list.length) {
      if (activeEntry.consecutiveErrors === 0) log("debug", `Couldn't refresh PR status for ${projectId}: ${errors.join("; ")}`);
      activeEntry.error = errors.join("\n");
      activeEntry.consecutiveErrors += 1;
      return;
    }
    if (errors.length) log("debug", `Partial PR status refresh for ${projectId}: ${errors.join("; ")}`);
    activeEntry.error = errors.length ? errors.join("\n") : null;
    activeEntry.consecutiveErrors = 0;
    const nextDigest = pullsDigest(nextPulls);
    const changed = nextDigest !== activeEntry.digest;
    activeEntry.pulls = nextPulls;
    activeEntry.digest = nextDigest;
    if (changed) store.touch();
    const canPoll = globalPollingActive
      && activeEntry.pollingActive
      && startGlobalEpoch === globalPollingEpoch
      && startEntryEpoch === activeEntry.pollingEpoch;
    if (canPoll && hasPendingChecks(nextPulls) && typeof setTimeout === "function") {
      const timer = setTimeout(() => {
        activeEntry.timer = null;
        if (projectPullCache.get(projectId) !== activeEntry) return;
        if (!globalPollingActive || !activeEntry.pollingActive || startGlobalEpoch !== globalPollingEpoch || startEntryEpoch !== activeEntry.pollingEpoch) return;
        void refreshProjectPulls(projectId, activeEntry.repos, options);
      }, pendingMs);
      const handle = /** @type {any} */ (timer);
      if (handle && typeof handle.unref === "function") handle.unref();
      activeEntry.timer = timer;
    }
  })().finally(() => {
    if (activeEntry.inFlight) activeEntry.inFlight = null;
  });
  await activeEntry.inFlight;
  return activeEntry.pulls;
}

/**
 * Synchronously return cached PRs for a project and kick off a non-blocking background refresh when stale.
 * Never blocks `board()` rendering.
 * @param {string} projectId
 * @param {readonly string[]} repos
 * @param {{ pendingRefreshMs?: number, idleRefreshMs?: number, errorBackoffMs?: number }} [options]
 * @returns {ProjectPull[]}
 */
export function getCachedProjectPulls(projectId, repos, options = {}) {
  const list = [...(repos ?? [])].filter(Boolean);
  if (!list.length || settings().showPullRequests === false) {
    const existing = projectPullCache.get(projectId);
    if (existing) {
      existing.pollingActive = false;
      existing.pollingEpoch += 1;
      clearEntryTimer(existing);
      projectPullCache.delete(projectId);
    }
    return [];
  }
  globalPollingActive = true;
  const reposKey = JSON.stringify(list);
  const existing = projectPullCache.get(projectId);
  if (existing) existing.pollingActive = true;
  const now = Date.now();
  const pendingMs = options.pendingRefreshMs ?? PENDING_PULL_REFRESH_MS;
  const idleMs = options.idleRefreshMs ?? IDLE_PULL_REFRESH_MS;
  const errorMs = options.errorBackoffMs ?? ERROR_PULL_BACKOFF_MS;
  const ttl = !existing
    ? 0
    : existing.consecutiveErrors > 0
      ? errorMs
      : hasPendingChecks(existing.pulls)
        ? pendingMs
        : idleMs;
  const stale = !existing || existing.reposKey !== reposKey || (now - existing.fetchedAt >= ttl);
  if (stale && !existing?.inFlight) {
    void refreshProjectPulls(projectId, list, { pendingRefreshMs: pendingMs });
  }
  return existing?.pulls ?? [];
}

/**
 * Trigger a non-blocking PR refresh for a project if polling is active, the project has cached linked repos,
 * and both the error backoff and minimum invalidate cooldown have elapsed.
 * @param {string} projectId
 * @param {{ cooldownMs?: number, errorBackoffMs?: number }} [options]
 */
export function invalidateProjectPulls(projectId, options = {}) {
  if (!globalPollingActive || settings().showPullRequests === false) return;
  const entry = projectPullCache.get(projectId);
  if (!entry || !entry.pollingActive || !entry.repos.length || entry.inFlight) return;
  const now = Date.now();
  const errorBackoffMs = options.errorBackoffMs ?? ERROR_PULL_BACKOFF_MS;
  if (entry.consecutiveErrors > 0 && now - entry.fetchedAt < errorBackoffMs) return;
  const cooldownMs = options.cooldownMs ?? MIN_INVALIDATE_COOLDOWN_MS;
  if (entry.fetchedAt > 0 && now - entry.fetchedAt < cooldownMs) return;
  entry.fetchedAt = 0;
  void refreshProjectPulls(projectId, entry.repos);
}

/** Stop active background PR polling timers (for example when the board panel closes). @param {string} [projectId] */
export function stopPullPolling(projectId) {
  if (projectId !== undefined) {
    const entry = projectPullCache.get(projectId);
    if (entry) {
      entry.pollingActive = false;
      entry.pollingEpoch += 1;
      clearEntryTimer(entry);
    }
    return;
  }
  globalPollingActive = false;
  globalPollingEpoch += 1;
  for (const entry of projectPullCache.values()) {
    entry.pollingActive = false;
    entry.pollingEpoch += 1;
    clearEntryTimer(entry);
  }
}

/** Clear cached project PR rollups and cancel any timers. @param {string} [projectId] */
export function clearProjectPullCache(projectId) {
  if (projectId !== undefined) {
    const entry = projectPullCache.get(projectId);
    if (entry) {
      entry.pollingActive = false;
      entry.pollingEpoch += 1;
      clearEntryTimer(entry);
      projectPullCache.delete(projectId);
    }
    return;
  }
  globalPollingActive = true;
  globalPollingEpoch += 1;
  for (const entry of projectPullCache.values()) {
    entry.pollingActive = false;
    entry.pollingEpoch += 1;
    clearEntryTimer(entry);
  }
  projectPullCache.clear();
}

/** Inspect whether a project currently has a cache entry or active polling timer (for tests). @param {string} projectId */
export function projectPullState(projectId) {
  const entry = projectPullCache.get(projectId);
  return {
    cached: Boolean(entry),
    hasTimer: Boolean(entry?.timer),
    pollingActive: Boolean(globalPollingActive && entry?.pollingActive),
    inFlight: Boolean(entry?.inFlight),
    consecutiveErrors: entry?.consecutiveErrors ?? 0,
  };
}
