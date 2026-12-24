// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const store = await import("./store.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const panel = await import("./test/support/kagan-panel.js");
const webList = await import("./web-list.js");
await store.ready();

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(rounds = 4) {
  for (let i = 0; i < rounds; i++) await flush();
}

test("list state is compact and checks which threads are on screen once", async () => {
  threads.state.projects.push({ id: "prj_1", kind: "project", name: "One", path: "/tmp/one", sort: 1 });
  threads.addThread("thr_list", { projectId: "prj_1", title: "List thread" });
  const ticket = await store.createTicket({ projectId: "prj_1", title: "List", kind: "task", description: "Long body" });
  panel.reset();
  host.reset();
  const response = await webList.handleListPage({ type: "state" });
  const found = response.state.tickets.find((item) => item.id === ticket.id);
  assert.ok(found);
  assert.equal(found.description, undefined);
  assert.equal(host.state.onScreenCalls, 1);
  host.state.onScreenCalls = 0;
  webList.onStoreChange();
  await settle();
  assert.equal(host.state.onScreenCalls, 0, "a state push does not ask the host for every thread");
  await webList.handleListPage({ type: "state" });
  assert.equal(host.state.onScreenCalls, 1);
});

test("a closed list panel stops refreshing", async () => {
  panel.reset();
  await webList.handleListPage({ type: "state" });
  panel.state.fail = true;
  webList.onStoreChange();
  await settle(6);
  threads.state.calls.list = 0;
  webList.onStoreChange();
  await settle(6);
  assert.equal(threads.state.calls.list, 0);
  panel.state.fail = false;
  await webList.handleListPage({ type: "state" });
  await settle();
});
