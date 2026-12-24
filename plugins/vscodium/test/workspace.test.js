import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdir, mkdtemp, realpath as fsRealpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveOpenPath } from '../paths.js';

const host = {};
globalThis.__vscodiumWorkspace = host;

const sources = new Map([
  [
    'kagan/threads',
    [
      'export function sidebar() { return globalThis.__vscodiumWorkspace.list; }',
      'export async function environment(id) {',
      '  globalThis.__vscodiumWorkspace.envCalls.push(id);',
      '  return { id, path: globalThis.__vscodiumWorkspace.environments[id] || null };',
      '}',
      'export async function get() { throw new Error("not used"); }',
      'export async function project() { throw new Error("not used"); }',
    ].join('\n'),
  ],
  [
    'kagan/process',
    [
      'export async function run(program, args, options) {',
      '  if (program !== "git") throw new Error("unexpected program " + program);',
      '  globalThis.__vscodiumWorkspace.gitCalls.push(options.cwd);',
      '  const output = globalThis.__vscodiumWorkspace.worktrees[options.cwd];',
      '  if (!output) return { exitCode: 1, stdout: "", stderr: "not a git repository" };',
      '  return { exitCode: 0, stdout: output, stderr: "" };',
      '}',
    ].join('\n'),
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (sources.has(specifier)) return { url: `mock:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('mock:kagan/')) {
      return { format: 'module', source: sources.get(url.slice('mock:'.length)), shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { otherFolders } = await import('../workspace.js');

function reset() {
  host.envCalls = [];
  host.gitCalls = [];
  host.environments = { env_1: '/work/env-1', env_2: '/work/env-2' };
  host.list = {
    projects: [
      { id: 'a', path: '/work/repo-a' },
      { id: 'personal', path: '/home/me' },
      { id: 'a', path: '/work/repo-a' },
    ],
    threads: [
      { id: 't1', projectId: 'a', environmentId: 'env_1' },
      { id: 't2', projectId: 'a', environmentId: 'env_1' },
      { id: 't3', projectId: 'a', environmentId: 'env_2' },
      { id: 't4', projectId: 'a', environmentId: null },
    ],
  };
  host.worktrees = {
    '/work/repo-a': 'worktree /work/repo-a\nworktree /work/repo-a-wt\n',
  };
}

test('other folders keep base folders, dedupe shared environments, and add worktrees', async () => {
  reset();
  const folders = await otherFolders('/work/repo-a-wt/src/a.ts');

  assert.deepEqual(host.envCalls.sort(), ['env_1', 'env_2'], 'one host call per unique environment');
  assert.equal(folders.includes('/home/me'), true, 'a personal folder without git stays allowed');
  assert.equal(folders.includes('/work/env-1'), true);
  assert.equal(folders.includes('/work/env-2'), true);
  assert.equal(folders.includes('/work/repo-a-wt'), true);
  assert.equal(folders.filter((folder) => folder === '/work/repo-a').length, 1, 'folders are unique');
});

test('a path inside a listed folder skips the git worktree processes', async () => {
  reset();
  const folders = await otherFolders('/work/env-2/src/a.ts');

  assert.deepEqual(host.gitCalls, []);
  assert.equal(folders.includes('/home/me'), true);
  assert.equal(folders.includes('/work/env-1'), true);
});

test('a path inside a project folder skips environment and git lookups too', async () => {
  reset();
  const folders = await otherFolders('/work/repo-a/src/a.ts');

  assert.deepEqual(host.envCalls, []);
  assert.deepEqual(host.gitCalls, []);
  assert.deepEqual(folders, ['/work/repo-a', '/home/me']);
});

test('a link inside a project opens into another listed project, environment or worktree by its real path', {
  skip: process.platform === 'win32' && 'directory links need privileges on Windows',
}, async () => {
  const base = await fsRealpath(await mkdtemp(join(tmpdir(), 'vscodium-workspace-')));
  try {
    const own = join(base, 'own');
    const proj = join(base, 'proj');
    const env = join(base, 'env');
    const wt = join(base, 'wt');
    const unlisted = join(base, 'unlisted');
    for (const dir of [own, proj, env, wt, unlisted]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'f.js'), 'x');
    }
    await symlink(proj, join(own, 'lproj'), 'dir');
    await symlink(env, join(own, 'lenv'), 'dir');
    await symlink(wt, join(own, 'lwt'), 'dir');
    await symlink(unlisted, join(own, 'lsecret'), 'dir');
    reset();
    host.list = { projects: [{ id: 'own', path: own }, { id: 'proj', path: proj }], threads: [{ environmentId: 'env_1' }] };
    host.environments = { env_1: env };
    host.worktrees = { [proj]: `worktree ${proj}\nworktree ${wt}\n` };
    const realpathOf = (/** @type {string} */ path) => fsRealpath(path).catch(() => null);
    const open = (/** @type {string} */ file) => resolveOpenPath(own, file, realpathOf, otherFolders);

    assert.equal(await open(join(own, 'lproj', 'f.js')), join(own, 'lproj', 'f.js'));
    assert.equal(await open(join(own, 'lenv', 'f.js')), join(own, 'lenv', 'f.js'));
    assert.equal(await open(join(own, 'lwt', 'f.js')), join(own, 'lwt', 'f.js'));
    await assert.rejects(open(join(own, 'lsecret', 'f.js')), /is outside this thread's folder/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
