// The manifest is what kagan reads before any plugin code runs, so a typo in it is an install
// failure rather than a failing test. These checks keep it in step with the files beside it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJobs } from '../jobs.js';
import { assetFor } from '../bundle.js';
import { FIRST_PORT, portOrder } from '../server.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(await readFile(join(root, 'kagan.json'), 'utf8'));

/** @type {any} */
const job = (fields) => ({ id: 'job_1', ...fields });

test('the manifest names a real entry file and a reverse-DNS id', () => {
  assert.match(manifest.id, /^dev\.kagan\.[a-z0-9-]+$/);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.entry, 'main.js');
});

test('every declared tool has a schema that matches its name and takes an object', async () => {
  for (const tool of manifest.tools) {
    assert.match(tool.name, /^[a-z0-9_-]{1,64}$/);
    assert.equal(tool.input, `schemas/${tool.name}.json`);
    const schema = JSON.parse(await readFile(join(root, tool.input), 'utf8'));
    assert.equal(schema.type, 'object', tool.name);
    assert.ok(Array.isArray(schema.required), tool.name);
    assert.equal(schema.additionalProperties, false, tool.name);
    assert.match(tool.scope, /^(all|tagged)$/);
  }
});

test('the manifest names one web panel page in the plugin folder', async () => {
  assert.equal(manifest.ui.panels.length, 1);
  const [panel] = manifest.ui.panels;
  assert.equal(panel.id, 'open');
  assert.equal(panel.title, 'VSCodium');
  assert.equal(panel.view, undefined);
  assert.equal(panel.web, 'ui/open.html');
  assert.equal(panel.placement, 'right');
  assert.equal(panel.follows, 'thread');
  assert.equal(panel.store, true);
  assert.equal(panel.icon, 'icons/open.svg');
  const open = manifest.commands.find((command) => command.id === 'open');
  assert.equal(open?.icon, 'icons/open.svg');
  assert.equal(open?.header, true);
  assert.equal(open?.key, undefined, 'no default key clashes with Canvas on Linux and Windows');
  assert.equal(open?.menu, undefined, 'the header command is already listed in the menu');
  assert.equal(typeof open?.description, 'string');
  const html = await readFile(join(root, panel.web), 'utf8');
  assert.match(html, /__kagan\/theme\.css/);
  assert.match(html, /id="try-again"/);
  assert.match(html, /<script type="module" src="app\.js"><\/script>/);
});

test('the entry is a job-loop module with no native view imports', async () => {
  const source = await readFile(join(root, manifest.entry), 'utf8');
  assert.match(source, /from 'kagan\/jobs'/);
  assert.doesNotMatch(source, /gpui-/);
  assert.doesNotMatch(source, /export default class/);
});

test('every command, CLI command and tool the manifest declares reaches a handler', async () => {
  const answer = createJobs({
    openFor: async () => 'Opened.',
    showPanel: async () => {},
    environmentPath: async () => '/w/b',
    resolvePath: async (path) => path,
  });
  for (const command of manifest.commands) {
    assert.ok(['always', 'thread', 'project'].includes(command.when), command.when);
    assert.equal(await answer(job({ kind: 'command', command: command.id })), null, command.id);
  }
  for (const group of manifest.cli) {
    for (const command of group.commands) {
      const result = /** @type {{ exitCode: number }} */ (await answer(job({ kind: 'cli', command: command.name, argv: [] })));
      assert.equal(result.exitCode, 0, command.name);
    }
  }
  for (const tool of manifest.tools) {
    const result = await answer(job({ kind: 'tool', name: tool.name, threadId: 'thr_1', input: { path: 'a.js' } }));
    assert.equal(/** @type {{ isError: boolean }} */ (result).isError, false, tool.name);
  }
});

test('the manifest fetches and declares exactly the ports the server tries', () => {
  const ports = manifest.powers.fetch.map((/** @type {{ host: string }} */ entry) => Number(new URL(entry.host).port));
  assert.deepEqual(ports, portOrder(null));
  assert.equal(FIRST_PORT, ports[0]);
  for (const entry of manifest.powers.fetch) {
    assert.equal(new URL(entry.host).hostname, '127.0.0.1');
    assert.deepEqual(entry.methods, ['GET']);
  }
  for (const entry of manifest.powers.sidecar) {
    assert.deepEqual(entry.ports, ports, entry.program);
  }
});

test('the powers name plain programs on PATH, or the bundled launchers in the data folder', () => {
  for (const entry of manifest.powers.run) {
    if (entry.from === 'data') {
      assert.match(entry.program, /^codium\//, 'a data program extracts under codium/');
      assert.doesNotMatch(entry.program, /(^|\/)\.\.(\/|$)/, 'no climbing out of the data folder');
      assert.doesNotMatch(entry.program, /\\/, 'forward slashes in the manifest');
    } else {
      assert.match(entry.program, /^[a-z0-9_.-]+$/i, 'a run power is a program on PATH, not a path');
      assert.equal(entry.from, undefined, 'a PATH program sets no source');
    }
  }
  assert.deepEqual(manifest.powers.areas, ['process', 'threads']);
});

test('the manifest targets the kagan with downloads and sidecar programs', () => {
  assert.equal(manifest.kagan, '>=0.27.0');
});

test('the bundled launchers match the pinned assets, and no PATH codium grant remains', () => {
  const programs = manifest.powers.run.map((/** @type {{ program: string }} */ entry) => entry.program);
  const sidecars = manifest.powers.sidecar.map((/** @type {{ program: string }} */ entry) => entry.program);
  const launchers = new Set();
  for (const platform of ['linux', 'darwin', 'win32']) {
    for (const arch of ['x64', 'arm64']) {
      const asset = assetFor(platform, arch);
      assert.ok(asset, `${platform}/${arch} resolves`);
      launchers.add(asset.launcher);
    }
  }
  assert.deepEqual([...launchers].sort(), ['codium/VSCodium.app/Contents/Resources/app/bin/codium', 'codium/bin/codium', 'codium/bin/codium.cmd']);
  assert.deepEqual([...sidecars].sort(), [...launchers].sort());
  for (const launcher of launchers) {
    assert.ok(programs.includes(launcher), launcher);
  }
  assert.ok(programs.includes('tar'), 'extractor');
  assert.equal(programs.includes('codium'), false, 'the system launcher is gone');
  assert.equal(sidecars.includes('codium'), false, 'the system launcher is gone');
  for (const entry of [...manifest.powers.run, ...manifest.powers.sidecar]) {
    assert.notEqual(entry.program, 'codium');
  }
  assert.equal(manifest.settings?.editor, undefined, 'there is no Editor setting');
  for (const entry of manifest.powers.sidecar) {
    assert.equal(entry.from, undefined);
    assert.equal(entry.env, undefined);
    assert.equal(entry.cwd, undefined);
    assert.deepEqual(entry.allowEnv, entry.program === 'codium/bin/codium' ? ['ELECTRON_OZONE_PLATFORM_HINT'] : undefined, entry.program);
  }
  for (const entry of manifest.powers.run) {
    if (entry.program === 'codium/bin/codium') {
      assert.deepEqual(entry.allowEnv, ['ELECTRON_OZONE_PLATFORM_HINT'], entry.program);
    }
  }
});

test('the downloads name the release hosts with a cap that covers the archives', () => {
  const hosts = Object.fromEntries(manifest.powers.downloads.map((/** @type {{ host: string, maxBytes: number }} */ entry) => [entry.host, entry.maxBytes]));
  assert.deepEqual(Object.keys(hosts).sort(), ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
  for (const [host, maxBytes] of Object.entries(hosts)) {
    assert.ok(/** @type {number} */ (maxBytes) >= 231406156, `${host} covers the largest archive`);
  }
});

test('the manifest has no Editor setting and no PATH codium grant', () => {
  assert.equal(manifest.settings, undefined);
  for (const entry of manifest.powers.run) {
    assert.notEqual(entry.program, 'codium');
  }
});
