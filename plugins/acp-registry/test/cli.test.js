// @ts-check
// lib/cli.js: list arguments and the tab-aligned table.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listTable, parseListArgs, runCli } from '../lib/cli.js';
import { selectDistribution } from '../lib/registry.js';

const agent = {
  id: 'demo-agent',
  name: 'Demo Agent',
  version: '1.2.3',
  description: 'Runs demos over ACP.',
  repository: null,
  icon: null,
  distribution: { npx: { package: '@demo/agent', args: ['--acp'] } },
};

test('list accepts only --refresh', () => {
  assert.deepEqual(parseListArgs([]), { refresh: false });
  assert.deepEqual(parseListArgs(['--refresh']), { refresh: true });
  assert.deepEqual(parseListArgs(['--nope']), { usage: 'unknown option --nope' });
});

test('list prints a tab-aligned header and one row per agent', () => {
  const line = selectDistribution(agent).line ?? '';
  const other = {
    ...agent,
    id: 'other',
    name: 'Other',
    version: '0.1.0',
    distribution: { uvx: { package: 'other' } },
  };
  const out = listTable([agent, other], [
    { command: line, label: 'Demo Agent', source: 'saved', installed: true, acp: true },
  ]);
  assert.equal(
    out,
    'id\tname\tversion\trunner\tstatus\n' +
      'demo-agent\tDemo Agent\t1.2.3\tnpx\tadded\n' +
      'other\tOther\t0.1.0\tuvx\tavailable\n',
  );
});

test('list handles an empty catalog without stray row separators', () => {
  assert.equal(listTable([], []), 'id\tname\tversion\trunner\tstatus\n\n');
});

function fakeCatalog(fields = {}) {
  const calls = [];
  return {
    calls,
    agents: [agent],
    programs: [],
    error: '',
    loading: false,
    async ensureCatalog(options = {}) {
      calls.push(['ensureCatalog', options]);
    },
    async addAgent(id) {
      calls.push(['addAgent', id]);
      if (id === 'bad') throw new Error('nope');
      return `Added ${id}`;
    },
    async removeAgent(id) {
      calls.push(['removeAgent', id]);
      return `Asked to remove ${id}`;
    },
    ...fields,
  };
}

test('runCli list prints the table and passes --refresh', async () => {
  const catalog = fakeCatalog();
  const out = await runCli({ command: 'list', argv: ['--refresh'] }, catalog);
  assert.equal(out.exitCode, 0);
  assert.equal(out.stderr, '');
  assert.match(out.stdout, /^id\tname\tversion\trunner\tstatus\ndemo-agent\tDemo Agent/);
  assert.deepEqual(catalog.calls[0], ['ensureCatalog', { refresh: true }]);
});

test('runCli list warns about a failed refresh but still lists cached rows', async () => {
  const catalog = fakeCatalog({ error: 'Could not refresh the agent list. Press Refresh to try again.' });
  const out = await runCli({ command: 'list', argv: [] }, catalog);
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout, /demo-agent/);
  assert.match(out.stderr, /Could not refresh/);
});

test('runCli list exits 1 when there is nothing cached to show', async () => {
  const catalog = fakeCatalog({ agents: [], error: 'Could not reach the agent registry.' });
  const out = await runCli({ command: 'list', argv: [] }, catalog);
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /Could not reach/);
});

test('runCli list reports bad options and unknown commands', async () => {
  const catalog = fakeCatalog();
  const bad = await runCli({ command: 'list', argv: ['--nope'] }, catalog);
  assert.equal(bad.exitCode, 2);
  assert.match(bad.stderr, /usage: kg acp-registry list \[--refresh\]/);
  const unknown = await runCli({ command: 'bogus', argv: [] }, catalog);
  assert.equal(unknown.exitCode, 2);
  assert.match(unknown.stderr, /unknown command bogus/);
});

test('runCli add and remove check arguments and report errors', async () => {
  const catalog = fakeCatalog();
  assert.equal((await runCli({ command: 'add', argv: [] }, catalog)).exitCode, 2);
  assert.equal((await runCli({ command: 'add', argv: ['demo'] }, catalog)).stdout, 'Added demo\n');
  const failed = await runCli({ command: 'add', argv: ['bad'] }, catalog);
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stderr, /nope/);
  assert.equal((await runCli({ command: 'remove', argv: [] }, catalog)).exitCode, 2);
  assert.equal((await runCli({ command: 'remove', argv: ['demo'] }, catalog)).stdout, 'Asked to remove demo\n');
});

test('runCli list says the status is unknown when saved programs cannot be listed', async () => {
  const unknown = await runCli({ command: 'list', argv: [] }, fakeCatalog({ programs: null, programsFailed: true }));
  assert.equal(unknown.exitCode, 0);
  assert.match(unknown.stdout, /npx\tunknown\n/);
  assert.match(unknown.stderr, /Could not list saved programs, so the status is unknown\./);
  const last = await runCli({ command: 'list', argv: [] }, fakeCatalog({ programsFailed: true }));
  assert.match(last.stdout, /npx\tavailable\n/);
  assert.match(last.stderr, /the last known one/);
});
