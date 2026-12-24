// Where a file really is, and whether it is allowed to open. Pure helpers with no kagan imports, and
// no platform of their own: the folder a path is checked against says how that path is written, so a
// Windows folder is checked the same way on every system that runs these tests.

/**
 * Whether `path` is absolute: `/w/a`, `C:\w\a` or `\\server\share\a`.
 * @param {string} path
 * @returns {boolean}
 */
export function isAbsolute(path) {
  return /^[\\/]/.test(path) || /^[a-zA-Z]:[\\/]/.test(path);
}

/**
 * @param {string} path
 * @returns {boolean} whether the path is written the Windows way
 */
export function windowsPath(path) {
  return path.includes('\\') || /^[a-zA-Z]:/.test(path);
}

/**
 * `path` with `.` and `..` resolved, in the separator it was written with. A `..` that would climb
 * above the start stays, so nothing above it can pass for a folder.
 * @param {string} path
 * @param {boolean} [windows] whether to read `\` as a separator, the way a Windows folder does
 * @returns {string}
 */
export function normalPath(path, windows = windowsPath(path)) {
  const drive = windows ? (/^[a-zA-Z]:/.exec(path)?.[0] ?? '') : '';
  const rest = path.slice(drive.length);
  const leading = /^[\\/]+/.exec(rest)?.[0] ?? '';
  /** @type {string[]} */
  const parts = [];
  for (const part of rest.split(windows ? /[\\/]+/ : '/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' && parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
    else parts.push(part);
  }
  return drive + (windows ? leading.replace(/[\\/]/g, '\\') : leading) + parts.join(windows ? '\\' : '/');
}

/**
 * @param {string} path
 * @param {boolean} windows
 * @returns {string[]} the parts of the path, with its root part first
 */
function partsOf(path, windows) {
  return normalPath(path, windows).split(windows ? /[\\/]+/ : '/').filter(Boolean);
}

/**
 * Whether `full` is inside `folder` or is the folder itself. Windows paths compare without case,
 * because the file system there does not have it.
 * @param {string} folder
 * @param {string} full
 * @returns {boolean}
 */
function inside(folder, full) {
  const windows = windowsPath(folder);
  const fold = windows ? (/** @type {string} */ value) => value.toLowerCase() : (/** @type {string} */ value) => value;
  const root = partsOf(folder, windows).map(fold);
  const path = partsOf(full, windows).map(fold);
  return path.length >= root.length && root.every((part, index) => part === path[index]);
}

/**
 * The full path when `file` stays inside `folder`, else null.
 * @param {string} folder
 * @param {string} file
 * @returns {string | null}
 */
export function pathInside(folder, file) {
  if (!isAbsolute(folder)) return null;
  const windows = windowsPath(folder);
  const full = normalPath(isAbsolute(file) ? file : `${folder}${windows ? '\\' : '/'}${file}`, windows);
  return inside(folder, full) ? full : null;
}

/**
 * @param {string[]} folders
 * @param {string} file
 * @returns {string | null}
 */
function pathInsideAny(folders, file) {
  for (const folder of folders) {
    const full = pathInside(folder, file);
    if (full) return full;
  }
  return null;
}

/**
 * A relative path opens only inside the thread's own folder. An absolute path may also sit in
 * another project or environment the window lists, or one of their git worktrees, which is where
 * an agent reading another thread's work finds them. The real location decides, so a symbolic
 * link cannot lead out.
 * @param {string} folder the thread's folder: its environment when it has one, else its project folder
 * @param {unknown} file
 * @param {((path: string) => Promise<string | null>) | null} realpathOf answers null when the path
 *   does not resolve, and is null itself on a system without `realpath`: the path is then judged as
 *   written, so the check does not resolve a link, and a missing file opens as an empty editor.
 * @param {string[] | ((path: string) => Promise<string[]>)} [also] other folders an absolute path may
 *   open in, or a lookup asked with the written path and again with the real path
 * @returns {Promise<string>} the path to open
 * @throws when the path is empty, has a line break, is missing, or is outside every allowed folder
 */
export async function resolveOpenPath(folder, file, realpathOf, also = []) {
  if (typeof file !== 'string' || file.trim() === '') {
    throw new Error('The path is empty.');
  }
  if (/[\0\r\n]/.test(file)) {
    throw new Error('The path has a line break or a NUL character.');
  }
  if (!isAbsolute(folder)) {
    throw new Error('This thread has no workspace folder yet.');
  }
  const path = file.trim();
  const ask = typeof also === 'function' ? also : () => Promise.resolve(also);
  /** @type {string[] | null} */
  let others = null;
  let full = pathInside(folder, path);
  if (!full && isAbsolute(path)) {
    others = await ask(path);
    full = pathInsideAny(others, path);
  }
  if (!full) {
    throw new Error(isAbsolute(path)
      ? `${path} is outside this thread's folder.`
      : `${path} leaves this thread's folder. A relative path has to stay inside it.`);
  }
  if (!realpathOf) return full;
  const realFolder = await realpathOf(folder);
  if (realFolder === null) throw new Error("This thread's folder cannot be read.");
  // Only an existing file opens. A dangling link, or a path behind one, does not resolve, so it is refused.
  const real = await realpathOf(full);
  if (real === null) {
    throw new Error(`${path} cannot be opened. It must be an existing file inside this thread's folder.`);
  }
  if (pathInside(realFolder, real) !== null) return full;
  const roots = others !== null && real === path ? others : await ask(real);
  if (!roots.some((root) => pathInside(root, real) !== null)) {
    throw new Error(`${path} is outside this thread's folder.`);
  }
  return full;
}

/**
 * Every git worktree of the given folders; a folder git fails on (not a repo, gone) is skipped.
 * @param {string[]} folders
 * @param {(folder: string) => Promise<string>} gitWorktreeList prints `git worktree list --porcelain`
 * @returns {Promise<string[]>} the folders as git lists them, in order, with repeats kept
 */
export async function worktreeFolders(folders, gitWorktreeList) {
  const lists = await Promise.all(folders.map((folder) => gitWorktreeList(folder).catch(() => '')));
  return lists.flatMap((porcelain) =>
    porcelain.split('\n').flatMap((line) => (line.startsWith('worktree ') ? [line.slice('worktree '.length).trim()] : [])),
  );
}
