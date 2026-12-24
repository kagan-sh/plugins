import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { serverFolders } from '../server.js';
import { flush, runtime, until, withPanel } from './runtime-fixture.js';

test('a panel that closes on a thread switch leaves the editor server running', async (t) => {
  let closed = false;
  const { panel, events, loads, pending, stops } = await withPanel(t, {
    load: async (_panelId, url) => {
      if (closed && url) throw new Error('the web panel is not open');
    },
  });
  await panel.sync();
  await flush();
  assert.equal(runtime.serverRunning(), true);
  const starts = () => events.filter((event) => event.startsWith('start ')).length;
  assert.equal(starts(), 1);

  closed = true;
  pending.put('thr_a', { path: '/w/a/b.js' });
  await panel.sync();
  await flush();
  assert.equal(runtime.serverRunning(), true, 'the server keeps running after the page is dropped');
  assert.equal(stops(), 0);
  assert.deepEqual(pending.take('thr_a'), { path: '/w/a/b.js' }, 'the request stays queued');

  closed = false;
  await panel.sync();
  await flush();
  assert.equal(starts(), 1, 'coming back to the thread reuses the running server');
  assert.match(loads.at(-1), /^http:\/\/127\.0\.0\.1:47321\//);
});

test('a retry waits for a stop in flight and keeps the new token', async (t) => {
  const { panel, world, dir, events, loads, setStop, setVersionReady } = await withPanel(t);
  await panel.sync();
  await flush();
  assert.equal(runtime.serverRunning(), true);
  assert.match(loads.at(-1), /^http:\/\/127\.0\.0\.1:47321\//);

  setVersionReady(false);
  let release = null;
  setStop(() => new Promise((resolve) => {
    release = () => {
      world.push({ state: 'stopped', reason: null });
      resolve();
    };
  }));
  world.push({ state: 'restarting', restarts: 1, exitCode: 1, reason: 'crashed', tail: 'boom' });
  world.push({ state: 'running', pid: 200, restarts: 1 });
  for (let i = 0; i < 400 && release === null; i += 1) {
    t.mock.timers.tick(1000);
    await flush();
  }
  assert.ok(release, 'the slow stop started after the restart timeout');
  const starts = () => events.filter((event) => event.startsWith('start ')).length;
  assert.equal(starts(), 1);

  setVersionReady(true);
  await panel.onPage({ id: 'job_2', kind: 'page', message: { type: 'retry' } });
  for (let i = 0; i < 50; i += 1) await flush();
  assert.equal(starts(), 1, 'no new start runs while the old stop is still in flight');

  release();
  await until(() => starts() === 2);
  await until(() => typeof loads.at(-1) === 'string' && loads.at(-1).startsWith('http://127.0.0.1:47321/'));
  await flush();
  assert.equal(runtime.serverRunning(), true);
  const token = new URL(loads.at(-1)).searchParams.get('tkn');
  assert.equal(await readFile(serverFolders(dir).tokenFile, 'utf8'), token, 'the new token file survived the old stop');
});
