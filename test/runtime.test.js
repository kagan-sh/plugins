import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flush, withPanel } from './runtime-fixture.js';
import { RESTARTING, STARTUP_TIMEOUT } from '../text.js';

test('a probe timeout after a restart tells the panel even when stopping emits stopped', async (t) => {
  const { world, posted, loads, panel, setVersionReady } = await withPanel(t);
  await panel.sync();
  await flush();
  assert.match(loads.at(-1), /^http:\/\/127\.0\.0\.1:47321\//);

  setVersionReady(false);
  world.push({ state: 'restarting', restarts: 1, exitCode: 1, reason: 'crashed', tail: 'boom' });
  await flush();
  assert.deepEqual(posted.at(-1), { lines: [RESTARTING], failed: false, busy: true });

  world.push({ state: 'running', pid: 200, restarts: 1 });
  await flush();
  for (let i = 0; i < 900; i += 1) {
    t.mock.timers.tick(300);
    await flush();
    if (posted.at(-1)?.lines?.[0] === STARTUP_TIMEOUT) break;
  }
  assert.deepEqual(posted.at(-1), { lines: [STARTUP_TIMEOUT], failed: true, busy: false });
  assert.equal(loads.at(-1), null, 'the panel leaves the starting-again page');
});
