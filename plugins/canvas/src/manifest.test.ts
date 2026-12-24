import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("kagan.json", root), "utf8"));

test("the manifest runs as a 0.27 web plugin with safe icons", () => {
  assert.equal(manifest.kagan, ">=0.27.0");
  const [panel] = manifest.ui.panels;
  const [command, show] = manifest.commands;
  assert.equal(panel.view, undefined);
  assert.equal(panel.web, "ui/index.html");
  assert.equal(panel.icon, "icon.svg");
  assert.equal(command.icon, "icon.svg");
  assert.notEqual(command.key, "secondary-shift-d");
  assert.deepEqual(show, { id: "show", title: "Open Canvas panel", when: "always", description: "Open the canvas beside the current thread" });
  assert.notEqual(command.title, show.title);
  assert.deepEqual(manifest.ui.status, { title: "Canvas", icon: "icon.svg", command: "show" });
  const html = readFileSync(new URL(panel.web, root), "utf8");
  assert.doesNotMatch(html, /<style\b|<script(?![^>]*\bsrc=)/i);
  for (const rel of new Set([panel.icon, command.icon])) {
    const path = new URL(rel, root);
    assert.ok(statSync(path).size <= 4096, `${rel} is under 4 KiB`);
    const svg = readFileSync(path, "utf8");
    assert.match(svg, /^<svg\b[^>]*\bcurrentColor\b/);
    assert.doesNotMatch(svg, /<script|<foreignObject|\bon\w+\s*=|(?:href|src)\s*=\s*["'](?:https?:|\/\/)/i);
  }
});
