// @ts-check
// Read-only git facts for a ticket's worktree, strictly through kagan/process.
import { query } from "kagan/database";
import { run as exec } from "kagan/process";
import * as threads from "kagan/threads";
import { environmentUsable, readEnvironment, resolveTicketEnvironment } from "./environments.js";

export async function runGit(cwd, args, options = {}) {
  try {
    return await exec("git", args, { cwd, timeoutMs: 15000, ...options });
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

async function environmentBranch(environmentId) {
  if (!environmentId) return { branch: null, path: null };
  try {
    const env = await threads.environment(String(environmentId));
    return {
      branch: env?.branch ? String(env.branch) : null,
      path: env?.provider === "worktree" && env?.path ? String(env.path) : null,
    };
  } catch {
    return { branch: null, path: null };
  }
}

function branchThreadRank(thread) {
  const role = thread?._role ?? thread?.role;
  const roleRank = role === "writer" || role == null ? 0 : role === "reviewer" ? 1 : 2;
  const live = thread?.archivedAt == null ? 0 : 1;
  return roleRank * 10 + live;
}

/**
 * Resolve a ticket's worktree branch from local host state only (no network calls).
 * Passing `options.threads` avoids extra host thread reads when the caller already has them.
 * @param {{ id?: string, number?: number, environmentId?: string | null }} ticket
 * @param {{ threads?: any[] }} [options]
 * @returns {Promise<string | null>}
 */
export async function ticketBranch(ticket, options = {}) {
  if (!ticket) return null;
  /** @type {string[]} */
  const environmentIds = [];
  const addEnvironment = (id) => {
    if (id && !environmentIds.includes(String(id))) environmentIds.push(String(id));
  };
  addEnvironment(ticket.environmentId);
  let threadList = Array.isArray(options.threads) ? options.threads : null;
  if (!threadList) {
    const rows = await query("SELECT thread_id, role FROM ticket_thread WHERE ticket_id = ? ORDER BY rowid DESC", [String(ticket.id ?? "")]).catch(() => []);
    threadList = [];
    for (const row of rows) {
      const thread = await threads.get(String(row.thread_id)).catch(() => null);
      if (thread) threadList.push({ ...thread, _role: row.role == null ? null : String(row.role) });
    }
  }
  for (const thread of [...threadList].sort((a, b) => branchThreadRank(a) - branchThreadRank(b))) {
    addEnvironment(thread?.environmentId);
  }
  let fallbackPath = null;
  for (const environmentId of environmentIds) {
    const found = await environmentBranch(environmentId);
    if (found.branch) return found.branch;
    if (!fallbackPath && found.path) fallbackPath = found.path;
  }
  if (fallbackPath) {
    const current = await runGit(fallbackPath, ["branch", "--show-current"]);
    if (current.exitCode === 0 && String(current.stdout).trim()) return String(current.stdout).trim();
  }
  return null;
}

/** The worktree path of a ticket, preferring its live environment and falling back to an attached thread. */
export async function ticketWorktree(ticket) {
  /** @type {string[]} */
  const ids = [];
  const add = (id) => {
    if (!id) return;
    const value = String(id);
    if (!ids.includes(value)) ids.push(value);
  };
  if (ticket?.environmentId) add(ticket.environmentId);
  if (ticket?.id) {
    try {
      const resolved = await resolveTicketEnvironment(ticket, { repair: false });
      add(resolved.environmentId);
    } catch { /* fall back to the stored environment */ }
  }
  for (const environmentId of ids) {
    const env = await readEnvironment(environmentId);
    if (!environmentUsable(env)) continue;
    if (env && env.provider === "worktree" && env.path) return String(env.path);
  }
  return null;
}

/** Project path is the last resort for read-only git probes. */
export async function ticketGitDir(ticket) {
  const worktree = await ticketWorktree(ticket);
  if (worktree) return { path: worktree, fromWorktree: true };
  try {
    const project = await threads.project(ticket.projectId);
    if (project?.path) return { path: String(project.path), fromWorktree: false };
  } catch { /* no project path */ }
  return { path: null, fromWorktree: false };
}

export async function collectWorktreeInfo(ticket, options = {}) {
  const { path, fromWorktree } = await ticketGitDir(ticket);
  const baseBranch = options.baseBranch || "origin/main";
  const info = {
    path, fromWorktree, baseBranch,
    branch: null, headSha: null, baseSha: null, dirty: null, dirtyFiles: [],
    latestCommit: null, available: false,
  };
  if (!path) return info;
  const probe = await runGit(path, ["rev-parse", "--is-inside-work-tree"]);
  if (probe.exitCode !== 0 || String(probe.stdout).trim() !== "true") return info;
  info.available = true;
  const [branch, head, status, log, base] = await Promise.all([
    runGit(path, ["branch", "--show-current"]),
    runGit(path, ["rev-parse", "HEAD"]),
    runGit(path, ["status", "--porcelain"]),
    runGit(path, ["log", "-1", "--oneline"]),
    runGit(path, ["merge-base", baseBranch, "HEAD"]),
  ]);
  if (branch.exitCode === 0) info.branch = String(branch.stdout).trim() || null;
  if (head.exitCode === 0) info.headSha = String(head.stdout).trim() || null;
  if (status.exitCode === 0) {
    const lines = String(status.stdout).split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
    info.dirty = lines.length > 0;
    info.dirtyFiles = lines;
  }
  if (log.exitCode === 0) info.latestCommit = String(log.stdout).trim() || null;
  if (base.exitCode === 0) info.baseSha = String(base.stdout).trim() || null;
  return info;
}

const DRIVE = /^[A-Za-z]:/;

/** Clean relative path with no traversal, absolute prefix, backslash, drive prefix, or leading dash. */
export function validateReceiptPath(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Receipt path must be a relative path");
  const path = value.trim();
  if (path.startsWith("/") || path.startsWith("\\")) throw new Error("Receipt path must be relative");
  if (path.includes("\\")) throw new Error("Receipt path cannot contain a backslash");
  if (DRIVE.test(path)) throw new Error("Receipt path cannot have a drive prefix");
  if (path.startsWith("-")) throw new Error("Receipt path cannot start with a dash");
  const parts = path.split("/");
  if (parts.some(part => part === "..")) throw new Error("Receipt path cannot contain ..");
  if (parts.some(part => part === "" || part === ".")) throw new Error("Receipt path has an empty segment");
  return path;
}

/** Reads a receipt from inside or outside .git without exposing arbitrary filesystem paths to the caller. */
export async function readReceipt(ticket, spec) {
  const path = validateReceiptPath(spec.path);
  const { path: cwd } = await ticketGitDir(ticket);
  if (!cwd) return { ok: false, error: "No worktree is available to read the receipt" };
  let result;
  if (path.startsWith(".git/")) {
    const subpath = path.slice(5);
    if (!subpath) return { ok: false, error: "Receipt path after .git/ must not be empty" };
    const gdir = await runGit(cwd, ["rev-parse", "--git-dir"]);
    if (gdir.exitCode !== 0) return { ok: false, error: "Could not resolve git dir for receipt" };
    const dir = String(gdir.stdout).trim();
    result = await runGit(cwd, ["-C", dir, "grep", "--no-index", "--no-color", "-h", "", "--", subpath]);
  } else {
    result = await runGit(cwd, ["grep", "--no-index", "--no-color", "-h", "", "--", path]);
  }
  if (result.exitCode !== 0) return { ok: false, error: `Receipt ${path} was not found in the repository` };
  let parsed;
  try { parsed = JSON.parse(String(result.stdout).trim()); }
  catch { return { ok: false, error: `Receipt ${path} is not valid JSON` }; }
  const baseBranch = spec.baseBranch || "origin/main";
  const [head, base] = await Promise.all([
    runGit(cwd, ["rev-parse", "HEAD"]),
    runGit(cwd, ["merge-base", baseBranch, "HEAD"]),
  ]);
  const errors = [];
  if (parsed.status !== "PASSED") errors.push(`receipt status is ${JSON.stringify(parsed.status)}, not "PASSED"`);
  if (head.exitCode !== 0) errors.push("could not read HEAD");
  else if (parsed.head_sha !== String(head.stdout).trim()) errors.push("receipt head_sha does not match HEAD");
  if (base.exitCode !== 0) errors.push(`could not read merge-base of ${baseBranch} and HEAD`);
  else if (parsed.base_sha !== String(base.stdout).trim()) errors.push("receipt base_sha does not match the merge-base");
  return { ok: errors.length === 0, error: errors.join("; "), path, receipt: parsed };
}
