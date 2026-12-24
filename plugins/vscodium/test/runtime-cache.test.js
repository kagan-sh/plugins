import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { flush, runtime, until, withPanel } from './runtime-fixture.js';
import { assetFor } from '../bundle.js';
import { STARTUP_TIMEOUT } from '../text.js';

async function install(t) {
  const world = await withPanel(t);
  const asset = assetFor(process.platform, process.arch);
  assert.ok(asset);
  const launcher = join(world.dir, asset.launcher);
  await mkdir(dirname(launcher), { recursive: true });
  await writeFile(launcher, '');
  return world;
}

test('a warm boot reuses the checked editor version', async (t) => {
  const { world, panel, runs, events } = await install(t);
  await panel.sync();
  await flush();
  assert.equal(runs(), 1, 'the first boot asks the launcher its version');

  world.push({ state: 'stopped', reason: null });
  await flush();
  assert.equal(runtime.serverRunning(), false);
  await panel.sync();
  await until(() => events.filter((event) => event.startsWith('start ')).length === 2);
  await flush();
  assert.equal(runs(), 1, 'the warm boot did not spawn the launcher for --version');
});

test('the editor starts whatever its own files hold, and leaves them alone', async (t) => {
  const { panel, dir } = await install(t);
  const workbench = join(dir, 'cli/serve-web/commit-1/out/vs/code/browser/workbench/workbench.js');
  await mkdir(dirname(workbench), { recursive: true });
  await writeFile(workbench, 'any build of the editor');
  await panel.sync();
  await flush();
  assert.equal(runtime.serverRunning(), true);
  assert.equal(await readFile(workbench, 'utf8'), 'any build of the editor');
});

test('a failed start checks the launcher version again on the next try', async (t) => {
  const { panel, world, runs, events, setVersionReady } = await install(t);
  await panel.sync();
  await flush();
  assert.equal(runs(), 1);
  world.push({ state: 'stopped', reason: null });
  await flush();

  setVersionReady(false);
  const retry = panel.sync();
  await until(() => events.filter((event) => event.startsWith('start ')).length === 2);
  world.push({ state: 'failed', reason: 'crashed', exitCode: 127 });
  for (let i = 0; i < 10; i += 1) {
    t.mock.timers.tick(1000);
    await flush();
  }
  await retry;
  assert.equal(runtime.serverRunning(), false);

  setVersionReady(true);
  await panel.sync();
  await flush();
  assert.equal(runs(), 2, 'the failed start dropped the remembered version');
});

test('an editor that fails while it runs has its launcher version checked again', async (t) => {
  const { panel, world, runs, events } = await install(t);
  await panel.sync();
  await flush();
  assert.equal(runs(), 1);
  world.push({ state: 'failed', reason: 'crashed', exitCode: 127 });
  await flush();
  await panel.sync();
  await until(() => events.filter((event) => event.startsWith('start ')).length === 2);
  await flush();
  assert.equal(runs(), 2);
});

test('a start that times out on every port checks the launcher version again on the next try', async (t) => {
  const { panel, runs, posted, setVersionReady } = await install(t);
  setVersionReady(false);
  const first = panel.sync();
  for (let i = 0; i < 2000 && posted.at(-1)?.failed !== true; i += 1) {
    t.mock.timers.tick(1000);
    await flush();
  }
  await first;
  await flush();
  assert.equal(runtime.serverRunning(), false);
  assert.equal(posted.at(-1)?.failed, true);
  assert.equal(runs(), 1);
  setVersionReady(true);
  await panel.sync();
  await flush();
  assert.equal(runs(), 2, 'the timed out start dropped the remembered version');
  assert.equal(runtime.serverRunning(), true);
});

test('a restart probe that times out checks the launcher version again on retry', async (t) => {
  const { panel, world, runs, posted, setVersionReady } = await install(t);
  await panel.sync();
  await flush();
  assert.equal(runs(), 1);
  setVersionReady(false);
  world.push({ state: 'restarting', restarts: 1, exitCode: 1, reason: 'crashed', tail: 'boom' });
  world.push({ state: 'running', pid: 200, restarts: 1 });
  for (let i = 0; i < 1000 && posted.at(-1)?.lines?.[0] !== STARTUP_TIMEOUT; i += 1) {
    t.mock.timers.tick(1000);
    await flush();
  }
  await flush();
  assert.equal(posted.at(-1)?.lines?.[0], STARTUP_TIMEOUT);
  assert.equal(runtime.serverRunning(), false);
  setVersionReady(true);
  await panel.sync();
  await flush();
  assert.equal(runs(), 2, 'the timed out restart dropped the remembered version');
  assert.equal(runtime.serverRunning(), true);
});

test('a restart probe refused by fetch checks the launcher version again on retry', async (t) => {
  const { panel, world, runs, posted, setFetchError } = await install(t);
  await panel.sync();
  await flush();
  assert.equal(runs(), 1);
  setFetchError(new Error('fetch to http://127.0.0.1:47321/version is not granted'));
  world.push({ state: 'restarting', restarts: 1, exitCode: 1, reason: 'crashed', tail: 'boom' });
  world.push({ state: 'running', pid: 200, restarts: 1 });
  await flush();
  await flush();
  assert.equal(posted.at(-1)?.failed, true);
  assert.equal(runtime.serverRunning(), false);
  setFetchError(null);
  await panel.sync();
  await flush();
  assert.equal(runs(), 2, 'the failed restart probe dropped the remembered version');
  assert.equal(runtime.serverRunning(), true);
});

test('a refused start checks the launcher version again on the next try', async (t) => {
  const { panel, runs, posted, setStartError } = await install(t);
  setStartError(new Error('spawn refused'));
  await panel.sync();
  await flush();
  assert.equal(runtime.serverRunning(), false);
  assert.equal(posted.at(-1)?.failed, true);
  assert.equal(runs(), 1);
  setStartError(null);
  await panel.sync();
  await flush();
  assert.equal(runs(), 2, 'the refused start dropped the remembered version');
  assert.equal(runtime.serverRunning(), true);
});

test('stops run one after another in order', async (t) => {
  const { setStop, stops } = await withPanel(t);
  const order = [];
  let release = null;
  setStop(() => {
    order.push('begin');
    if (order.length === 1) {
      return new Promise((resolve) => {
        release = () => {
          order.push('end');
          resolve();
        };
      });
    }
    return Promise.resolve();
  });
  const first = runtime.stopServer();
  await flush();
  const second = runtime.stopServer();
  await flush();
  assert.equal(stops(), 1, 'the second stop waits for the first');
  release();
  await first;
  await second;
  await flush();
  assert.equal(stops(), 2);
  assert.deepEqual(order, ['begin', 'end', 'begin']);
});
