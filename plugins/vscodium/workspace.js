// Where a thread's editor opens: its environment folder when it has one, else its project folder.
// The only host I/O in this file is the `threads` and `process` areas.

import { run } from 'kagan/process';
import { environment, get, project, sidebar } from 'kagan/threads';
import { pathInside, worktreeFolders } from './paths.js';

/** How long one `git worktree list` may take. */
const GIT_TIMEOUT_MS = 5000;

/**
 * @param {string} threadId
 * @returns {Promise<string>}
 */
export async function threadFolder(threadId) {
  const thread = await get(threadId);
  const environmentPath = thread.environmentId ? (await environment(thread.environmentId)).path : null;
  const folder = environmentPath || (await project(thread.projectId)).path;
  if (!folder) throw new Error('This thread has no workspace folder yet.');
  return folder;
}

/**
 * The other folders an absolute path may open in: every project and environment the window lists,
 * and every git worktree of those. A folder that is gone, or not a repo, stays as itself. A window
 * that cannot be read has no other folders, which still leaves a path inside the thread's own folder.
 * @param {string} [file] the path being opened; when it is inside a listed folder, git is not asked
 * @returns {Promise<string[]>}
 */
export async function otherFolders(file) {
  try {
    const list = sidebar();
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {string[]} */
    const folders = [];
    /** @param {string | null | undefined} folder */
    const add = (folder) => {
      if (!folder || seen.has(folder)) return;
      seen.add(folder);
      folders.push(folder);
    };
    for (const entry of list.projects) add(entry.path);
    if (file && folders.some((folder) => pathInside(folder, file) !== null)) return folders;
    const ids = [...new Set(list.threads.map((thread) => thread.environmentId).filter(Boolean))];
    const environments = await Promise.all(
      ids.map((id) => environment(/** @type {string} */ (id)).then((entry) => entry.path, () => null)),
    );
    for (const folder of environments) add(folder);
    if (file && folders.some((folder) => pathInside(folder, file) !== null)) return folders;
    for (const folder of await worktreeFolders(folders, gitWorktrees)) add(folder);
    return folders;
  } catch {
    return [];
  }
}

/**
 * @param {string} folder
 * @returns {Promise<string>}
 */
async function gitWorktrees(folder) {
  const result = await run('git', ['worktree', 'list', '--porcelain'], { cwd: folder, timeoutMs: GIT_TIMEOUT_MS });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout;
}
