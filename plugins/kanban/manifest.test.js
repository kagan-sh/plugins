import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('manifest command keys are unique and open-board uses secondary-shift-u', async () => {
  const manifest = JSON.parse(await readFile(new URL('./kagan.json', import.meta.url), 'utf8'));
  const keys = manifest.commands.flatMap((command) => command.key ?? []);
  assert.equal(new Set(keys).size, keys.length);
  const board = manifest.commands.find((command) => command.id === 'open-board');
  assert.equal(board?.key, 'secondary-shift-u');
  assert.ok(!keys.includes('cmd-shift-k'));
});

test('manifest panels and commands carry safe monochrome SVG icons', async () => {
  const manifest = JSON.parse(await readFile(new URL('./kagan.json', import.meta.url), 'utf8'));
  assert.equal(manifest.kagan, '>=0.27.0');
  const icons = new Set([
    manifest.icon,
    ...manifest.commands.map((command) => command.icon),
    ...manifest.ui.panels.map((panel) => panel.icon),
  ]);
  const header = manifest.commands.filter((command) => command.header);
  assert.deepEqual(header.map(({ id, when, icon }) => ({ id, when, icon })), [
    { id: "board", when: "thread", icon: "icons/board.svg" },
  ]);
  const openTicket = manifest.commands.find((command) => command.id === "open-ticket");
  assert.equal(openTicket?.header, undefined);
  assert.equal(openTicket?.menu, true);
  assert.equal(openTicket?.when, "thread");
  assert.equal(manifest.ui.status, undefined, "the plugin asks for no activity strip item");
  assert.equal(manifest.commands.find((command) => command.id === "open-board")?.when, "always");
  for (const rel of icons) {
    assert.match(rel, /^icons\/[a-z-]+\.svg$/);
    const svg = await readFile(new URL(`./${rel}`, import.meta.url), 'utf8');
    assert.ok(Buffer.byteLength(svg) <= 4096, `${rel} is under 4 KiB`);
    assert.match(svg, /^<svg\b[^>]*\bcurrentColor\b/);
    assert.doesNotMatch(svg, /<script|<foreignObject|\bon\w+\s*=|(?:href|src)\s*=\s*["'](?:https?:|\/\/)/i);
  }
});

test('manifest cli usages fit the host limit and avoid backticks', async () => {
  const manifest = JSON.parse(await readFile(new URL('./kagan.json', import.meta.url), 'utf8'));
  for (const group of manifest.cli) {
    for (const cmd of group.commands) {
      if (cmd.usage !== undefined) {
        assert.ok(cmd.usage.length <= 200, `${group.name} ${cmd.name} usage is ${cmd.usage.length} chars`);
        assert.ok(cmd.usage.trim().length > 0, `${group.name} ${cmd.name} usage is not blank`);
        assert.ok(!cmd.usage.includes('`'), `${group.name} ${cmd.name} usage has no backtick`);
      }
    }
  }
});
