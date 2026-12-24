import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flush, runtime, until, withPanel } from './runtime-fixture.js';
import { STARTING, panelText } from '../text.js';

test('a stopped sidecar replaces the editor page with the failure view and Try again', async (t) => {
  const { world, posted, loads, panel, events } = await withPanel(t);
  await panel.sync();
  await flush();
  assert.match(loads.at(-1), /^http:\/\/127\.0\.0\.1:47321\//);

  world.push({ state: 'stopped', reason: null });
  await flush();
  assert.deepEqual(posted.at(-1), {
    lines: [panelText('stopped')],
    failed: true,
    busy: false,
  });
  assert.equal(loads.at(-1), null, 'the panel leaves the dead editor address');
  assert.equal(runtime.serverRunning(), false);

  await panel.onPage({ id: 'job_2', kind: 'page', message: { type: 'retry' } });
  await until(() => events.filter((event) => event.startsWith('start ')).length === 2);
  await until(() => typeof loads.at(-1) === 'string' && loads.at(-1).startsWith('http://127.0.0.1:47321/'));
  assert.match(loads.at(-1), /^http:\/\/127\.0\.0\.1:47321\//);
  assert.deepEqual(posted.at(-1), { lines: [STARTING], failed: false, busy: true });
});
