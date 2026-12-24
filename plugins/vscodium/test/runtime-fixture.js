// Shared isolated runtime harness: a fake host, timers and a panel wired to the real runtime module.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { createPanel } from '../controller.js';
import { createPending } from '../pending.js';
import { BUNDLED_VERSION } from '../bundle.js';

const host = {};
globalThis.__vscodiumHost = host;

const mocks = new Map([
  ['kagan/downloads', 'export async function download() { throw new Error("download not expected"); }'],
  [
    'kagan/process',
    'export function run(...args) { return globalThis.__vscodiumHost.run(...args); }',
  ],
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

export const runtime = await import('../runtime.js');

export const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

export async function until(check) {
  for (let i = 0; i < 1000; i += 1) {
    if (check()) return;
    await flush();
  }
  assert.fail('the condition was not reached');
}

function fakeHost(port, onState) {
  let seq = 0;
  let waiter = null;
  let runs = 0;
  let stops = 0;
  let stopImpl = null;
  let startError = null;
  const queued = [];
  const status = {
    program: 'codium/bin/codium',
    port,
    pid: 100,
    restarts: 0,
    exitCode: null,
    reason: null,
    tail: '',
  };
  const push = (fields) => {
    seq += 1;
    const next = { ...status, seq, ...fields };
    onState?.(next);
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(next);
    } else {
      queued.push(next);
    }
    return next;
  };
  host.run = async () => {
    runs += 1;
    return { exitCode: 0, stdout: `${BUNDLED_VERSION}\n`, stderr: '' };
  };
  host.start = async (_program, _args, options) => {
    if (startError) throw startError;
    return push({ state: 'running', port: options.port });
  };
  host.changed = (afterSeq) => {
    const index = queued.findIndex((item) => item.seq > afterSeq);
    if (index !== -1) return Promise.resolve(queued.splice(index, 1)[0]);
    return new Promise((resolve) => {
      waiter = resolve;
    });
  };
  host.stop = async () => {
    stops += 1;
    if (stopImpl) return stopImpl();
    push({ state: 'stopped' });
  };
  return {
    push,
    runs: () => runs,
    stops: () => stops,
    setStop: (impl) => {
      stopImpl = impl;
    },
    setStartError: (error) => {
      startError = error;
    },
  };
}

export async function withPanel(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vscodium-runtime-'));
  process.dataDir = dir;
  const savedFetch = globalThis.fetch;
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let started = false;
  let versionReady = options.versionReady ?? true;
  let fetchError = null;
  const events = [];
  globalThis.fetch = async (url) => {
    events.push(`probe ${url}`);
    if (fetchError) throw fetchError;
    return { status: started && versionReady ? 200 : 404 };
  };
  const storage = new Map();
  if (options.savedPort !== undefined) storage.set('port', String(options.savedPort));
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const world = fakeHost(47321, (state) => {
    if (state.state === 'stopped' || state.state === 'failed') started = false;
  });
  t.after(async () => {
    world.setStop(null);
    world.push({ state: 'stopped' });
    await flush();
    globalThis.fetch = savedFetch;
    if (savedStorage) Object.defineProperty(globalThis, 'localStorage', savedStorage);
    else delete globalThis.localStorage;
    await rm(dir, { recursive: true, force: true });
  });
  const startSidecar = host.start;
  host.start = async (...args) => {
    events.push(`start ${args[2].port}`);
    const status = await startSidecar(...args);
    started = true;
    return status;
  };
  const posted = [];
  const loads = [];
  const pending = createPending(60_000);
  const panel = createPanel({
    context: () => ({ threadId: 'thr_a' }),
    log: () => {},
    onContextChanged: () => new Promise(() => {}),
    load: async (panelId, url) => {
      events.push(`load ${url}`);
      loads.push(url);
      if (options.load) return options.load(panelId, url);
    },
    post: async (_panelId, state) => {
      posted.push(state);
    },
    ensureServer: runtime.ensureServer,
    startStatus: runtime.startStatus,
    kindOf: runtime.kindOf,
    detailOf: runtime.detailOf,
    noticeOf: runtime.noticeOf,
    pending,
    serverActive: runtime.serverActive,
    threadFolder: async () => '/w/a',
  });
  runtime.listenServer((event) => {
    panel.serverEvent(event).catch(() => {});
  });
  return {
    world,
    dir,
    runs: world.runs,
    stops: world.stops,
    setStop: world.setStop,
    setStartError: world.setStartError,
    posted,
    loads,
    pending,
    panel,
    events,
    setVersionReady: (value) => {
      versionReady = value;
    },
    setFetchError: (error) => {
      fetchError = error;
    },
  };
}
