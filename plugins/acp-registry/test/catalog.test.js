// @ts-check
// lib/catalog.js: cache/network policy, page protocol, row actions, errors.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCatalog } from '../lib/catalog.js';
import { runCli } from '../lib/cli.js';
import { parseRegistry, selectDistribution } from '../lib/registry.js';
import { cachePath, iconPath } from '../lib/store.js';

const GOOD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';

const rawAgent = (fields = {}) => ({
  id: 'demo',
  name: 'Demo',
  version: '1.0.0',
  description: 'Demo agent',
  repository: 'https://example.com/demo',
  icon: 'https://cdn.agentclientprotocol.com/icons/demo.svg',
  authors: ['Ada'],
  license: 'MIT',
  website: 'https://example.com',
  distribution: { npx: { package: '@demo/agent', args: ['--acp'] } },
  ...fields,
});

const agent = () => parseRegistry(JSON.stringify([rawAgent()])).agents[0];
const lineOf = (entry) => selectDistribution(entry).line ?? '';

function response(status, body = '', headers = {}) {
  const bytes = new TextEncoder().encode(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => body,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function setup(options = {}) {
  const files = new Map();
  const calls = { fetch: [], saved: [], removed: [], posts: [], toasts: [], logs: [], urls: [] };
  const now = options.now ?? 1_000_000_000;
  let programs = options.programs ?? [];
  const deps = {
    fetch: async (url, init) => {
      calls.fetch.push({ url, init });
      if (options.fetch) return options.fetch(url, init);
      return response(404);
    },
    fs: {
      readFile: async (path) => {
        if (!files.has(path)) throw new Error('ENOENT');
        return /** @type {string} */ (files.get(path));
      },
      writeFile: async (path, data) => {
        files.set(path, data);
      },
      mkdir: async () => {},
    },
    dataDir: () => '/data',
    listPrograms: async () => programs,
    saveProgram: async (input) => {
      calls.saved.push(input);
      programs = [
        // Like kagan: a saved name in any case is one entry.
        ...programs.filter((p) => p.source !== 'saved' || p.label.toLowerCase() !== input.name.toLowerCase()),
        {
          command: input.line,
          label: input.name,
          source: 'saved',
          installed: true,
          pinned: false,
          acp: input.acp !== false,
        },
      ];
    },
    removeProgram: async (name) => {
      calls.removed.push(name);
      programs = programs.filter((entry) => entry.label !== name);
    },
    log: (level, message) => calls.logs.push({ level, message }),
    toast: async (message) => calls.toasts.push(message),
    post: async (panel, message) => calls.posts.push({ panel, message }),
    openUrl: async (url) => calls.urls.push(url),
    now: () => now,
  };
  const catalog = createCatalog({ ...deps, ...(options.deps ?? {}) });
  if (options.cache) {
    files.set(cachePath('/data'), JSON.stringify(options.cache));
  }
  return { catalog, calls, files, setPrograms: (next) => { programs = next; } };
}

test('fresh cache loads without a network call and refreshes programs', async () => {
  const entry = agent();
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000 - 1000, etag: 'v1', agents: [entry] },
  });
  await catalog.ensureCatalog();
  assert.equal(calls.fetch.length, 0);
  assert.deepEqual(catalog.agents.map((a) => a.id), ['demo']);
  assert.equal(catalog.loading, false);
  assert.equal(catalog.error, '');
});

test('stale cache revalidates with ETag and a 304 refreshes its timestamp', async () => {
  const entry = agent();
  const now = 1_000_000_000;
  const { catalog, calls, files } = setup({
    now,
    cache: { fetchedAt: now - 25 * 60 * 60 * 1000, etag: 'v1', agents: [entry] },
    fetch: async () => response(304),
  });
  await catalog.ensureCatalog();
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.fetch[0].init.headers['If-None-Match'], 'v1');
  assert.equal(catalog.agents.length, 1);
  const written = JSON.parse(/** @type {string} */ (files.get(cachePath('/data'))));
  assert.equal(written.fetchedAt, now);
  assert.equal(written.etag, 'v1');
});

test('stale cache keeps the list and gives a next step when the refresh fails', async () => {
  const entry = agent();
  const { catalog, calls } = setup({
    cache: { fetchedAt: 0, etag: 'v1', agents: [entry] },
    fetch: async () => response(500),
  });
  await catalog.ensureCatalog();
  assert.deepEqual(catalog.agents.map((a) => a.id), ['demo']);
  assert.match(catalog.error, /Could not refresh the agent list \(HTTP 500\)\. Press Refresh/);
  assert.ok(calls.logs.some((entry) => entry.level === 'warn' && entry.message.includes('HTTP 500')));
  assert.equal(catalog.loading, false);
});

test('offline with no cache explains what to do next', async () => {
  const { catalog, calls } = setup({
    fetch: async () => {
      throw new Error('curl failed: offline');
    },
  });
  await catalog.ensureCatalog();
  assert.equal(catalog.agents.length, 0);
  assert.equal(catalog.loading, false);
  assert.equal(catalog.errorTitle, 'Could not load agents');
  assert.match(catalog.error, /Could not reach the agent registry\. Check your connection, then press Refresh\./);
  assert.ok(calls.logs.some((entry) => entry.level === 'error' && entry.message.includes('offline')));
});

test('an unreadable registry answers with plain words', async () => {
  const { catalog } = setup({ fetch: async () => response(200, 'not json') });
  await catalog.ensureCatalog();
  assert.match(catalog.error, /unreadable list\. Press Refresh/);
});

test('a fresh in-memory catalog still picks up changed programs', async () => {
  const entry = agent();
  const { catalog, setPrograms } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [entry] },
  });
  await catalog.ensureCatalog();
  assert.deepEqual(catalog.programs, []);
  setPrograms([
    { command: lineOf(entry), label: 'Demo', source: 'saved', installed: true, pinned: false, acp: true },
  ]);
  await catalog.ensureCatalog();
  assert.equal(catalog.programs.length, 1);
});

test('page updates still post without an open page and log a rejected post as debug', async () => {
  const entry = agent();
  let fail = true;
  const { catalog, calls } = setup({
    cache: { fetchedAt: 0, agents: [entry] },
    fetch: async () => response(304),
    deps: {
      post: async (panel, message) => {
        calls.posts.push({ panel, message });
        if (fail) {
          fail = false;
          throw new Error('panel is not open');
        }
      },
    },
  });
  await catalog.ensureCatalog({ refresh: true });
  await new Promise((r) => setTimeout(r, 0));
  const count = calls.posts.length;
  await catalog.ensureCatalog({ refresh: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.posts.length > count);
  assert.equal(calls.logs.some((entry) => entry.level === 'error'), false);
  assert.ok(calls.logs.some((entry) => entry.level === 'debug'));
});

test('every page push is the full state, never a patch', async () => {
  const entry = agent();
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [entry] },
  });
  await catalog.ensureCatalog();
  const state = await catalog.handlePage({ type: 'state' });
  assert.equal(state.type, 'state');
  assert.equal(state.agents.length, 1);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.posts.length >= 1);
  for (const post of calls.posts) {
    assert.equal(post.message.type, 'state');
    assert.ok(Array.isArray(post.message.agents));
  }
  assert.equal(calls.posts.at(-1).message.agents.length, 1);
});

test('a first network load pushes the new agents to the page', async () => {
  const { catalog, calls } = setup({
    fetch: async () => response(200, JSON.stringify({ agents: [rawAgent()] })),
  });
  await catalog.handlePage({ type: 'state' });
  await new Promise((r) => setTimeout(r, 0));
  const last = calls.posts.at(-1).message;
  assert.equal(last.type, 'state');
  assert.equal(last.loading, false);
  assert.deepEqual(last.agents.map((a) => a.id), ['demo']);
});

test('addAgent caches a valid icon and saves the command line', async () => {
  const entry = agent();
  const { catalog, calls, files } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [entry] },
    fetch: async () => response(200, GOOD_SVG),
  });
  await catalog.ensureCatalog();
  const message = await catalog.addAgent('demo');
  assert.match(message, /Added Demo \(npx\)/);
  assert.equal(calls.saved.length, 1);
  assert.equal(calls.saved[0].name, 'Demo');
  assert.equal(calls.saved[0].line, lineOf(entry));
  assert.equal(calls.saved[0].acp, true);
  assert.equal(calls.saved[0].icon, 'icons/demo.svg');
  assert.equal(files.get(iconPath('/data', 'demo')), GOOD_SVG);
  assert.equal(catalog.programs.length, 1);
});

test('addAgent saves without an icon when the icon fetch or content is bad', async () => {
  const entry = agent();
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [entry] },
    fetch: async () => response(200, '<script>alert(1)</script>'),
  });
  await catalog.ensureCatalog();
  const message = await catalog.addAgent('demo');
  assert.match(message, /No icon\.$/);
  assert.equal(calls.saved[0].icon, undefined);
  assert.ok(calls.logs.some((entry) => entry.level === 'warn' && entry.message.includes('icon')));
});

test('addAgent names an unknown agent with a next step', async () => {
  const { catalog } = setup({ cache: { fetchedAt: 1_000_000_000, agents: [agent()] } });
  await catalog.ensureCatalog();
  await assert.rejects(() => catalog.addAgent('nope'), /unknown agent nope; refresh the list first/);
});

test('removeAgent uses the saved name kagan knows', async () => {
  const entry = agent();
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [entry] },
    programs: [
      { command: lineOf(entry), label: 'Demo', source: 'saved', installed: true, pinned: false, acp: true },
    ],
  });
  await catalog.ensureCatalog();
  const message = await catalog.removeAgent('demo');
  assert.deepEqual(calls.removed, ['Demo']);
  assert.match(message, /Asked to remove Demo/);
  assert.equal(catalog.programs.length, 0);
});

test('a failed row action shows a toast and leaves the catalog error alone', async () => {
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
  });
  await catalog.handlePage({ type: 'state' });
  await catalog.handlePage({ type: 'add', id: 'nope' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(catalog.error, '');
  assert.ok(calls.toasts.some((message) => message.includes('Could not add nope')));
  assert.ok(calls.toasts[0].includes('refresh the list first'));
  const last = calls.posts.at(-1).message;
  assert.deepEqual(last.busy, {});
});

test('a second click on a busy row does nothing', async () => {
  const entry = agent();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [entry] },
    fetch: async (url) => {
      if (url.includes('registry.json')) return response(404);
      await gate;
      return response(200, GOOD_SVG);
    },
  });
  await catalog.ensureCatalog();
  await catalog.handlePage({ type: 'add', id: 'demo' });
  await catalog.handlePage({ type: 'add', id: 'demo' });
  release();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.saved.length, 1);
});

test('openUrl accepts only https links', async () => {
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
  });
  await assert.rejects(() => catalog.handlePage({ type: 'openUrl', url: 'http://example.com' }), /https/);
  await catalog.handlePage({ type: 'openUrl', url: 'https://example.com/demo' });
  assert.deepEqual(calls.urls, ['https://example.com/demo']);
});

test('openUrl failure is shown as a toast instead of a page error', async () => {
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
    deps: { openUrl: async () => { throw new Error('no browser'); } },
  });
  await catalog.handlePage({ type: 'openUrl', url: 'https://example.com/demo' });
  assert.ok(calls.toasts.some((message) => message.includes('Could not open the link')));
});

test('unknown page messages reject clearly', async () => {
  const { catalog } = setup({});
  await assert.rejects(() => catalog.handlePage({ type: 'bogus' }), /Unknown page message bogus/);
});

test('an old-shape cache revalidates without an ETag and gets trust fields', async () => {
  const old = {
    id: 'demo',
    name: 'Demo',
    version: '1.0.0',
    description: 'Demo agent',
    repository: 'https://example.com/demo',
    icon: null,
    distribution: { npx: { package: '@demo/agent', args: ['--acp'] } },
  };
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, etag: 'old-etag', agents: [old] },
    fetch: async () => response(200, JSON.stringify({ agents: [rawAgent()] })),
  });
  await catalog.ensureCatalog();
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.fetch[0].init.headers['If-None-Match'], undefined);
  assert.deepEqual(catalog.agents[0].authors, ['Ada']);
  assert.equal(catalog.agents[0].license, 'MIT');
});

test('a cache with a corrupt entry refetches fully and recovers the lost agent', async () => {
  const entry = agent();
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, etag: 'v1', agents: [entry, { ...entry, id: 'BAD' }] },
    fetch: async () => response(200, JSON.stringify({ agents: [rawAgent(), rawAgent({ id: 'second', name: 'Second' })] })),
  });
  await catalog.ensureCatalog();
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.fetch[0].init.headers['If-None-Match'], undefined);
  assert.deepEqual(catalog.agents.map((a) => a.id), ['demo', 'second']);
});

test('a cache write failure keeps the new agents and names the real cause', async () => {
  const { catalog, calls } = setup({
    fetch: async () => response(200, JSON.stringify({ agents: [rawAgent()] })),
    deps: {
      fs: {
        readFile: async () => {
          throw new Error('ENOENT');
        },
        mkdir: async () => {},
        writeFile: async () => {
          throw new Error('ENOSPC: no space left on device');
        },
      },
    },
  });
  await catalog.ensureCatalog();
  assert.equal(catalog.agents.length, 1);
  assert.equal(catalog.errorTitle, 'Agent list not saved');
  assert.match(catalog.error, /Could not save the agent cache: ENOSPC/);
  assert.match(catalog.error, /press Refresh/);
  assert.doesNotMatch(catalog.error, /Could not reach/);
  assert.ok(calls.logs.some((entry) => entry.message.includes('ENOSPC')));
  assert.equal(calls.posts.at(-1).message.agents.length, 1);
  assert.equal(calls.posts.at(-1).message.errorTitle, 'Agent list not saved');
});

const savedDemo = {
  command: '/my/own/demo --profile work',
  label: 'Demo',
  source: 'saved',
  installed: true,
  pinned: false,
  acp: true,
};
const failingLookup = async () => {
  throw new Error('busy');
};

test('a failed lookup of saved programs keeps the list, refuses changes, and heals on the next lookup', async () => {
  let fail = true;
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
    deps: {
      listPrograms: async () => {
        if (fail) throw new Error('busy');
        return [savedDemo];
      },
    },
  });
  await catalog.ensureCatalog();
  assert.deepEqual(catalog.agents.map((a) => a.id), ['demo']);
  assert.equal(calls.posts.at(-1).message.programs, null);
  assert.equal(calls.posts.at(-1).message.programsFailed, true);
  assert.equal(catalog.error, '');
  await assert.rejects(() => catalog.addAgent('demo'), /not known yet; try again/);
  await assert.rejects(() => catalog.removeAgent('demo'), /not known yet; try again/);
  assert.deepEqual([calls.saved, calls.removed], [[], []]);

  fail = false;
  await catalog.ensureCatalog();
  assert.deepEqual(calls.posts.at(-1).message.programs, [savedDemo]);
  assert.equal(calls.posts.at(-1).message.programsFailed, false);
});

test('a slow lookup of saved programs shows no agents yet and refuses an add', async () => {
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = () => resolve([savedDemo]);
  });
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
    deps: { listPrograms: () => gate },
  });
  const load = catalog.ensureCatalog();
  await new Promise((r) => setTimeout(r, 0));
  const early = await catalog.handlePage({ type: 'state' });
  assert.deepEqual([early.agents, early.loading], [[], true]);
  await catalog.handlePage({ type: 'add', id: 'demo' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.saved.length, 0);
  assert.equal(calls.toasts.length, 1);
  release();
  await load;
  assert.deepEqual(catalog.agents.map((a) => a.id), ['demo']);
});

test('a stale cached list shows with its programs before the network answers', async () => {
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = () => resolve(response(304));
  });
  const { catalog, calls } = setup({
    cache: { fetchedAt: 0, etag: 'v1', agents: [agent()] },
    programs: [savedDemo],
    fetch: () => gate,
  });
  const load = catalog.ensureCatalog();
  await new Promise((r) => setTimeout(r, 0));
  const { agents, programs } = calls.posts.at(-1).message;
  assert.deepEqual([agents.length, programs], [1, [savedDemo]]);
  release();
  await load;
});

test('an add looks again and never replaces a line the page did not show', async () => {
  let lookup = async () => [];
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
    deps: { listPrograms: () => lookup() },
  });
  await catalog.ensureCatalog();
  lookup = failingLookup;
  await assert.rejects(() => catalog.addAgent('demo'), /could not check your saved programs; try again/);
  lookup = async () => [savedDemo];
  await assert.rejects(() => catalog.addAgent('demo'), /its saved command just changed; check it and try again/);
  assert.equal(calls.saved.length, 0);
  assert.deepEqual(calls.posts.at(-1).message.programs, [savedDemo]);
  await catalog.addAgent('demo');
  assert.equal(calls.saved.length, 1, 'the shown line may be updated');
});

test('an add refuses the name of a saved terminal program in any case', async () => {
  for (const label of ['Demo', 'dEMO']) {
    const { catalog, calls } = setup({
      cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
      programs: [{ ...savedDemo, label, acp: false }],
    });
    await catalog.ensureCatalog();
    await assert.rejects(
      () => catalog.addAgent('demo'),
      new RegExp(`already saved a terminal program named ${label}; rename it first`),
    );
    assert.equal(calls.saved.length, 0);
  }
});

test('a line saved in another case while the page is open is not replaced', async () => {
  const { catalog, calls, setPrograms } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
  });
  await catalog.ensureCatalog();
  setPrograms([{ ...savedDemo, label: 'DEMO' }]);
  await assert.rejects(() => catalog.addAgent('demo'), /its saved command just changed/);
  assert.equal(calls.saved.length, 0);
});

test('only an update from the page saves under the name the person used', async () => {
  const { catalog, calls } = setup({
    cache: {
      fetchedAt: 1_000_000_000,
      agents: parseRegistry(JSON.stringify([rawAgent({ name: 'Demo Agent' })])).agents,
    },
    programs: [{ ...savedDemo, label: 'DEMO' }],
  });
  await catalog.ensureCatalog();
  const out = await runCli({ command: 'add', argv: ['demo'] }, catalog);
  assert.equal(out.exitCode, 0);
  assert.equal(calls.saved[0].name, 'Demo Agent');
  assert.equal(catalog.programs[0].command, savedDemo.command, 'the own line stays');

  await catalog.addAgent('demo', lineOf(catalog.agents[0]));
  assert.equal(calls.saved[1].name, 'DEMO');
  assert.equal(catalog.programs.length, 2);
});

test('remove finds a program saved under the id in another case when the agent left the list', async () => {
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
    programs: [{ ...savedDemo, label: 'GONE' }],
  });
  await catalog.ensureCatalog();
  await catalog.removeAgent('gone');
  assert.deepEqual(calls.removed, ['GONE']);
});

test('a built-in program with the same name does not count as saved', async () => {
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
    programs: [{ ...savedDemo, source: 'known', acp: false }],
  });
  await catalog.ensureCatalog();
  await catalog.addAgent('demo');
  assert.equal(calls.saved.length, 1);
});

test('the first push with agents already has their saved programs', async () => {
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
    programs: [savedDemo],
  });
  await catalog.ensureCatalog();
  const first = calls.posts.find((post) => post.message.agents.length > 0);
  assert.deepEqual(first.message.programs, [savedDemo]);
});

test('a lookup that fails later keeps the last known programs', async () => {
  let fail = false;
  const { catalog } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [agent()] },
    deps: { listPrograms: async () => (fail ? failingLookup() : [savedDemo]) },
  });
  await catalog.ensureCatalog();
  fail = true;
  await catalog.ensureCatalog();
  assert.deepEqual(catalog.programs, [savedDemo]);
  assert.equal(catalog.programsFailed, true);
});

test('a failed lookup and a failed refresh are both reported', async () => {
  const { catalog } = setup({
    cache: { fetchedAt: 0, agents: [agent()] },
    fetch: async () => response(500),
    deps: { listPrograms: failingLookup },
  });
  await catalog.ensureCatalog();
  assert.equal(catalog.errorTitle, 'Showing the last list');
  assert.equal(catalog.programsFailed, true);
});

test('a cache save failure after a 304 keeps the cached list and names the save', async () => {
  const entry = agent();
  const now = 1_000_000_000;
  const old = now - 25 * 60 * 60 * 1000;
  const { catalog } = setup({
    now,
    fetch: async () => response(304),
    deps: {
      fs: {
        readFile: async () => JSON.stringify({ fetchedAt: old, etag: 'v1', agents: [entry] }),
        mkdir: async () => {},
        writeFile: async () => {
          throw new Error('ENOSPC: no space left on device');
        },
      },
    },
  });
  await catalog.ensureCatalog();
  assert.deepEqual(catalog.agents.map((a) => a.id), ['demo']);
  assert.equal(catalog.errorTitle, 'Agent list not saved');
  assert.match(catalog.error, /Could not save the agent cache: ENOSPC.*press Refresh/);
});

test('an offline refresh after a failed save keeps the newer in-memory list', async () => {
  const entry = agent();
  const oldCache = JSON.stringify({ fetchedAt: 100, etag: 'v1', agents: [entry] });
  let online = true;
  const { catalog, calls } = setup({
    cache: { fetchedAt: 100, etag: 'v1', agents: [entry] },
    fetch: async () => {
      if (!online) throw new Error('offline');
      return response(200, JSON.stringify({ agents: [rawAgent({ name: 'New Demo' })] }), { etag: 'v2' });
    },
    deps: {
      fs: {
        readFile: async () => oldCache,
        mkdir: async () => {},
        writeFile: async () => {
          throw new Error('ENOSPC: no space left on device');
        },
      },
    },
  });
  await catalog.ensureCatalog();
  assert.equal(catalog.agents[0].name, 'New Demo');
  online = false;
  await catalog.ensureCatalog({ refresh: true });
  assert.equal(catalog.agents[0].name, 'New Demo');
  assert.equal(calls.fetch.at(-1).init.headers['If-None-Match'], 'v2');
  assert.equal(catalog.errorTitle, 'Showing the last list');
});

test('add refuses a stale shown line instead of saving a different one', async () => {
  const entry = agent();
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [entry] },
  });
  await catalog.ensureCatalog();
  await catalog.handlePage({ type: 'add', id: 'demo', line: 'npx -y @demo/agent --old' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.saved.length, 0);
  assert.ok(calls.toasts.some((message) => /changed; refresh the list/.test(message)));
  await catalog.handlePage({ type: 'add', id: 'demo', line: lineOf(entry) });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.saved.length, 1);
  assert.equal(calls.saved[0].line, lineOf(entry));
});

test('a failed remove shows a toast naming the agent', async () => {
  const entry = agent();
  const { catalog, calls } = setup({
    cache: { fetchedAt: 1_000_000_000, agents: [entry] },
    programs: [
      { command: lineOf(entry), label: 'Demo', source: 'saved', installed: true, pinned: false, acp: true },
    ],
    deps: {
      removeProgram: async () => {
        throw new Error('approval denied');
      },
    },
  });
  await catalog.ensureCatalog();
  await catalog.handlePage({ type: 'remove', id: 'demo' });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.toasts.some((message) => message === 'Could not remove Demo: approval denied'));
  assert.equal(catalog.error, '');
});

test('a refresh asked during a load runs again once the load lands', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let callsCount = 0;
  const { catalog, calls } = setup({
    fetch: async () => {
      callsCount += 1;
      if (callsCount === 1) await gate;
      return response(200, JSON.stringify({ agents: [rawAgent()] }));
    },
  });
  const first = catalog.ensureCatalog();
  await new Promise((r) => setTimeout(r, 0));
  const second = catalog.ensureCatalog({ refresh: true });
  release();
  await Promise.all([first, second]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.fetch.length, 2);
});

test('a failed refresh keeps its error while the next refresh is loading', async () => {
  const entry = agent();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let call = 0;
  const { catalog, calls } = setup({
    cache: { fetchedAt: 0, etag: 'v1', agents: [entry] },
    fetch: async () => {
      call += 1;
      if (call === 1) return response(500);
      await gate;
      return response(200, JSON.stringify({ agents: [rawAgent()] }));
    },
  });
  await catalog.ensureCatalog({ refresh: true });
  const failed = catalog.error;
  assert.match(failed, /HTTP 500/);
  const pending = catalog.ensureCatalog({ refresh: true });
  await new Promise((r) => setTimeout(r, 0));
  const loadingState = calls.posts.at(-1).message;
  assert.equal(loadingState.loading, true);
  assert.equal(loadingState.error, failed);
  release();
  await pending;
  assert.equal(catalog.error, '');
});
