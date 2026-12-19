import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { BUNDLED_VERSION } from '../bundle.js';
import { serverFolders } from '../server.js';

const host = {};
globalThis.__vscodiumHost = host;

const mocks = new Map([
  ['kagan/downloads', 'export async function download() { throw new Error("download not expected"); }'],
  ['kagan/process', 'export function run(...args) { return globalThis.__vscodiumHost.run(...args); }'],
  [
    'kagan/sidecar',
    [
      'export function start(...args) { return globalThis.__vscodiumHost.start(...args); }',
      'export function changed(...args) { return globalThis.__vscodiumHost.changed(...args); }',
      'export function stop(...args) { return globalThis.__vscodiumHost.stop(...args); }',
    ].join('\n'),
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (mocks.has(specifier)) return { url: `mock:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('mock:kagan/')) {
      const source = mocks.get(url.slice('mock:'.length));
      if (source !== undefined) return { format: 'module', source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const runtime = await import('../runtime.js');

test('the token goes in the token file, never on argv', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vscodium-token-'));
  process.dataDir = dir;
  const savedFetch = globalThis.fetch;
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let started = false;
  globalThis.fetch = async () => ({ status: started ? 200 : 404 });
  const storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  });
  t.after(async () => {
    globalThis.fetch = savedFetch;
    if (savedStorage) Object.defineProperty(globalThis, 'localStorage', savedStorage);
    else delete globalThis.localStorage;
    await rm(dir, { recursive: true, force: true });
  });

  let launched = null;
  host.run = async () => ({ exitCode: 0, stdout: `${BUNDLED_VERSION}\n`, stderr: '' });
  host.start = async (program, args, options) => {
    started = true;
    launched = { program, args, options };
    return {
      seq: 1,
      program,
      state: 'running',
      port: options.port,
      pid: 100,
      restarts: 0,
      exitCode: null,
      reason: null,
      tail: '',
    };
  };
  host.changed = () => new Promise(() => {});
  host.stop = async () => {};

  const server = await runtime.ensureServer();
  const tokenFile = serverFolders(dir).tokenFile;
  assert.ok(launched, 'the sidecar started');
  const flag = launched.args.indexOf('--connection-token-file');
  assert.notEqual(flag, -1, 'the token file flag is passed');
  assert.equal(launched.args[flag + 1], tokenFile);
  assert.equal(launched.args.includes('--connection-token'), false, 'the inline token flag is gone');
  assert.equal(launched.args.join(' ').includes(server.token), false, 'the token is not on argv');
  assert.equal(await readFile(tokenFile, 'utf8'), server.token, 'the token file holds the token');
});

test('stopping the server removes the token file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vscodium-token-'));
  process.dataDir = dir;
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const tokenFile = serverFolders(dir).tokenFile;
  await writeFile(tokenFile, 'ab'.repeat(16));
  host.stop = async () => {};
  await runtime.stopServer();
  await assert.rejects(readFile(tokenFile, 'utf8'), { code: 'ENOENT' }, 'the token file is removed');
});
