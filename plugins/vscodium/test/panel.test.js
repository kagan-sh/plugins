import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPanel } from '../controller.js';
import { createPending } from '../pending.js';
import { NO_THREAD, RESTARTING, STARTING, panelText } from '../text.js';

const token = 'ab'.repeat(16);
const tick = () => new Promise((resolve) => setImmediate(resolve));
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await tick();
};

function setup(options = {}) {
  const calls = { load: [], post: [], logs: [], ensure: 0, folders: [] };
  const seams = {
    context: () => options.context?.() ?? { threadId: 'thr_a', props: options.props },
    log: (level, message) => calls.logs.push([level, message]),
    onContextChanged: () => options.onContextChanged?.() ?? new Promise(() => {}),
    load: async (panelId, url) => {
      calls.load.push([panelId, url]);
      if (options.load) return options.load(panelId, url);
    },
    post: async (panelId, message) => {
      calls.post.push([panelId, message]);
      if (options.post) return options.post(panelId, message);
    },
    ensureServer: async () => {
      calls.ensure += 1;
      if (options.ensureServer) return options.ensureServer(calls.ensure);
      return { port: 47321, token };
    },
    startStatus: () => options.startStatus?.() ?? null,
    kindOf: (error) => (options.kindOf ? options.kindOf(error) : error?.kind ?? 'start'),
    detailOf: (error) => (error instanceof Error ? error.message : String(error)),
    noticeOf: (error) => (options.noticeOf ? options.noticeOf(error) : undefined),
    pending: options.pending ?? createPending(60000),
    serverActive: () => options.serverActive?.() ?? false,
    threadFolder: async (threadId) => {
      calls.folders.push(threadId);
      if (options.threadFolder) return options.threadFolder(threadId);
      return options.folder ?? '/w/a';
    },
  };
  return {
    calls,
    controller: createPanel(seams),
  };
}

const page = (fields) => ({ id: 'job_1', kind: 'page', ...fields });

test('ready paints the starting state and starts the server', async () => {
  const world = setup();
  const state = await world.controller.onPage(page({ message: { type: 'ready' } }));
  assert.deepEqual(state, { lines: [STARTING], failed: false, busy: false });
  await flush();
  assert.equal(world.calls.ensure, 1);
  assert.equal(world.calls.load.length, 1);
  assert.match(world.calls.load[0][1], /^http:\/\/127\.0\.0\.1:47321\//);
});

test('a ready after returning from the editor skips the retry, then the next ready syncs again', async () => {
  const world = setup();
  await world.controller.sync();
  assert.equal(world.calls.load.length, 1);

  await world.controller.serverEvent({
    kind: 'stopped',
    detail: 'gone',
    notice: 'VSCodium stopped. Press Try again.',
  });
  assert.deepEqual(world.calls.load.at(-1), ['open', null]);

  const state = await world.controller.onPage(page({ message: { type: 'ready' } }));
  assert.deepEqual(state, {
    lines: ['VSCodium stopped. Press Try again.'],
    failed: true,
    busy: false,
  });
  await flush();
  assert.equal(world.calls.ensure, 1, 'the skipped ready does not retry the server');

  await world.controller.onPage(page({ message: { type: 'ready' } }));
  await flush();
  assert.equal(world.calls.ensure, 2, 'a later ready syncs again');
});

test('a failed load of the panel own page clears the ready skip', async () => {
  let failReturn = false;
  const world = setup({
    load: async (_panelId, url) => {
      if (url === null && failReturn) throw new Error('the web panel is not open');
    },
  });
  await world.controller.sync();
  failReturn = true;
  await world.controller.serverEvent({
    kind: 'stopped',
    detail: 'gone',
    notice: 'VSCodium stopped. Press Try again.',
  });
  assert.deepEqual(world.calls.load.at(-1), ['open', null]);

  const state = await world.controller.onPage(page({ message: { type: 'ready' } }));
  assert.equal(state.failed, true);
  await flush();
  assert.equal(world.calls.ensure, 2, 'the failed return leaves ready syncing the next time');
});

test('retry is ignored while a start is busy', async () => {
  let release = null;
  const world = setup({
    ensureServer: () => new Promise((resolve) => {
      release = () => resolve({ port: 47321, token });
    }),
  });
  const running = world.controller.sync();
  await flush();
  assert.equal(world.calls.ensure, 1);
  assert.deepEqual(world.calls.post.at(-1)[1], { lines: [STARTING], failed: false, busy: true });

  const state = await world.controller.onPage(page({ message: { type: 'retry' } }));
  assert.deepEqual(state, { lines: [STARTING], failed: false, busy: true });
  await flush();
  assert.equal(world.calls.ensure, 1, 'retry does not start a second server');

  release();
  await running;
  assert.equal(world.calls.load.length, 1);
});

test('retry after a failure clears it and starts again', async () => {
  let fail = true;
  const world = setup({
    ensureServer: async () => {
      if (fail) throw new Error('another listener answers on the port');
      return { port: 47321, token };
    },
  });
  await world.controller.sync();
  assert.equal(world.calls.ensure, 1);
  assert.deepEqual(world.calls.post.at(-1)[1], {
    lines: [panelText('start')],
    failed: true,
    busy: false,
  });

  fail = false;
  const state = await world.controller.onPage(page({ message: { type: 'retry' } }));
  assert.deepEqual(state, { lines: [STARTING], failed: false, busy: false });
  assert.deepEqual(world.calls.post.at(-1)[1], { lines: [STARTING], failed: false, busy: false });
  await flush();
  assert.equal(world.calls.ensure, 2);
  assert.equal(world.calls.load.length, 1);
  assert.match(world.calls.load[0][1], /^http:\/\/127\.0\.0\.1:47321\//);
});

test('restarting returns to the panel own page with the restarting text, and ready reloads the editor', async () => {
  const world = setup();
  await world.controller.sync();
  assert.equal(world.calls.load.length, 1);
  const firstUrl = world.calls.load[0][1];

  await world.controller.serverEvent({ kind: 'restarting' });
  assert.deepEqual(world.calls.load.at(-1), ['open', null]);
  assert.deepEqual(world.calls.post.at(-1)[1], {
    lines: [RESTARTING],
    failed: false,
    busy: true,
  });

  await world.controller.serverEvent({ kind: 'ready' });
  assert.equal(world.calls.ensure, 2);
  assert.equal(world.calls.load.length, 3);
  assert.equal(world.calls.load.at(-1)[1], firstUrl);
});

test('a thread with no panel target shows the no-thread text', async () => {
  const world = setup({ context: () => ({ threadId: null }) });
  await world.controller.sync();
  assert.deepEqual(world.calls.post.at(-1)[1], {
    lines: [NO_THREAD],
    failed: false,
    busy: false,
  });
  assert.equal(world.calls.ensure, 0);
});

test('the same editor address is not loaded again unless a new request forces it', async () => {
  const pending = createPending(60000);
  const world = setup({ pending });
  pending.put('thr_a', { path: '/w/a/a.js', line: 2 });
  await world.controller.sync();
  assert.equal(world.calls.load.length, 1);
  const firstUrl = world.calls.load[0][1];

  await world.controller.sync();
  assert.equal(world.calls.load.length, 1, 'the same page stays');

  pending.put('thr_a', { path: '/w/a/a.js', line: 2 });
  await world.controller.sync();
  assert.equal(world.calls.load.length, 2, 'a new request loads again');
  assert.equal(world.calls.load[1][1], firstUrl);
});

test('a context change does not start the server for a closed panel, and an unload stops the loop', async () => {
  let changes = 0;
  const world = setup({
    serverActive: () => false,
    load: async (_panelId, url) => {
      if (url === null) throw new Error('the web panel is not open');
    },
    onContextChanged: async () => {
      changes += 1;
      if (changes > 1) throw new Error('the plugin was unloaded');
      return undefined;
    },
  });
  await world.controller.watchContext();
  assert.equal(changes, 2, 'the loop stops when the host rejects the context wait');
  assert.equal(world.calls.ensure, 0, 'a closed panel does not start the editor server');
  assert.equal(world.calls.load.length, 1);
  assert.deepEqual(world.calls.load[0], ['open', null]);
});

test('an open panel starts the server on a context change', async () => {
  let changes = 0;
  const world = setup({
    serverActive: () => false,
    onContextChanged: async () => {
      changes += 1;
      if (changes > 1) throw new Error('the plugin was unloaded');
      return undefined;
    },
  });
  await world.controller.watchContext();
  assert.equal(world.calls.ensure, 1);
  assert.equal(world.calls.load.length, 2, 'the open check and then the editor page');
});

test('an unknown page message is rejected', async () => {
  const world = setup();
  await assert.rejects(
    world.controller.onPage(page({ message: { type: 'nope' } })),
    /Unknown page message/,
  );
});

test('a sync that finds the panel closed keeps the queued file and the server', async () => {
  let closed = false;
  const pending = createPending(60000);
  pending.put('thr_a', { path: '/w/a/a.js', line: 3 });
  const world = setup({
    pending,
    serverActive: () => !closed,
    load: async (_panelId, url) => {
      if (url && closed) throw new Error('the web panel is not open');
    },
  });
  await world.controller.sync();
  closed = true;
  pending.put('thr_a', { path: '/w/a/b.js' });
  await world.controller.sync();
  assert.deepEqual(pending.take('thr_a'), { path: '/w/a/b.js' });
  assert.equal(world.calls.logs.length, 0, 'a closed panel is not a failure');
});

test('a context change on the same thread does not load the editor again', async () => {
  let changes = 0;
  const world = setup({
    serverActive: () => true,
    onContextChanged: async () => {
      changes += 1;
      if (changes > 2) throw new Error('the script is unloading');
    },
  });
  await world.controller.sync();
  await world.controller.watchContext();
  assert.equal(world.calls.load.length, 1);
});

test('the editor follows the thread on screen after a hop to another thread and back during a start', async () => {
  let threadId = 'thr_a';
  let active = false;
  let change = () => {};
  let started = () => {};
  const start = new Promise((resolve) => {
    started = () => resolve({ port: 47321, token });
  });
  const world = setup({
    context: () => ({ threadId, projectId: 'p1' }),
    onContextChanged: () => new Promise((resolve) => {
      change = resolve;
    }),
    ensureServer: () => {
      active = true;
      return start;
    },
    serverActive: () => active,
    threadFolder: (id) => `/w/${id}`,
  });
  const show = async (id) => {
    threadId = id;
    change();
    await flush();
  };
  const folder = () => new URL(world.calls.load.at(-1)[1]).searchParams.get('folder');

  world.controller.watchContext();
  await world.controller.onPage(page({ message: { type: 'ready' } }));
  await flush();
  await show('thr_b');
  await world.controller.onPage(page({ message: { type: 'ready' } }));
  await flush();
  await show('thr_a');
  started();
  await flush();
  assert.equal(folder(), '/w/thr_a');
  await show('thr_b');
  assert.equal(folder(), '/w/thr_b');
});

test('a context change after a thread moves to another project reloads the new folder', async () => {
  let changes = 0;
  let context = { threadId: 'thr_a', projectId: 'p1' };
  let folder = '/w/old';
  const world = setup({
    context: () => context,
    threadFolder: async () => folder,
    onContextChanged: async () => {
      changes += 1;
      if (changes === 1) return undefined;
      if (changes === 2) {
        context = { threadId: 'thr_a', projectId: 'p2' };
        folder = '/w/new';
        return undefined;
      }
      throw new Error('the plugin was unloaded');
    },
  });
  await world.controller.watchContext();
  assert.equal(changes, 3);
  assert.match(world.calls.load.at(-1)[1], /folder=%2Fw%2Fnew/, 'the same thread id in another project reloaded');
});

test('a page load that fails forgets the address so the next sync loads the editor again', async () => {
  let closed = false;
  const pending = createPending(60000);
  const world = setup({
    pending,
    load: async (_panelId, url) => {
      if (url && closed) throw new Error('the web panel is not open');
    },
  });
  pending.put('thr_a', { path: '/w/a/a.js' });
  await world.controller.sync();
  assert.equal(world.calls.load.length, 1);
  closed = true;
  pending.put('thr_a', { path: '/w/a/b.js' });
  await world.controller.sync();
  assert.equal(world.calls.load.length, 2, 'the new request tried to load while the panel was closed');
  pending.take('thr_a');
  closed = false;
  await world.controller.sync();
  assert.equal(world.calls.load.length, 3, 'the reopened panel loads the editor again');
  assert.match(world.calls.load[2][1], /^http:\/\/127\.0\.0\.1:47321\//);
});
