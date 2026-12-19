// @ts-check
// Routes page jobs to the board and list controllers and runs their passive watchers.
import * as host from "kagan/host";
import * as store from "./store.js";
import * as boardWeb from "./web-board.js";
import * as listWeb from "./web-list.js";

/** @param {any} job */
export async function handlePageJob(job) {
  const message = job.message && typeof job.message === "object" ? job.message : {};
  if (job.panelId === "board") return boardWeb.handleBoardPage(message);
  if (job.panelId === "list") return listWeb.handleListPage(message);
  throw new Error(`Unknown panel ${String(job.panelId)}`);
}

/** Starts passive watchers for context and store changes. They wait on host promises; no polling. */
export function startWeb() {
  void (async () => {
    for (;;) {
      const value = await host.onContextChanged();
      await boardWeb.onContextChange(value).catch((error) => host.log("warn", `Board context refresh failed: ${error}`));
      listWeb.onContextChange();
    }
  })().catch((error) => host.log("warn", `Context watcher stopped: ${error}`));
  let generation = store.currentGeneration();
  void (async () => {
    for (;;) {
      generation = await store.nextChange(generation);
      boardWeb.onStoreChange();
      listWeb.onStoreChange();
    }
  })().catch((error) => host.log("warn", `Store watcher stopped: ${error}`));
}
