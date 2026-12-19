import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Observed = { target: object; options: MutationObserverInit | undefined };
const observers: FakeMutationObserver[] = [];

class FakeMutationObserver {
  observed: Observed[] = [];
  disconnected = false;
  private readonly callback: () => void;

  constructor(callback: () => void) {
    this.callback = callback;
    observers.push(this);
  }

  observe(target: object, options?: MutationObserverInit) {
    this.observed.push({ target, options });
  }

  disconnect() {
    this.disconnected = true;
  }

  trigger() {
    this.callback();
  }
}

const documentElement = {};
const head = {};
const mediaListeners = new Set<() => void>();
const darkQuery = {
  matches: false,
  addEventListener(type: string, listener: () => void) {
    if (type === "change") mediaListeners.add(listener);
  },
  removeEventListener(type: string, listener: () => void) {
    if (type === "change") mediaListeners.delete(listener);
  },
};
let scheme = "light";

Object.defineProperty(globalThis, "document", { configurable: true, value: { documentElement, head } });
Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, value: () => ({ colorScheme: scheme }) });
Object.defineProperty(globalThis, "MutationObserver", { configurable: true, value: FakeMutationObserver });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    matchMedia(query: string) {
      assert.equal(query, "(prefers-color-scheme: dark)");
      return darkQuery;
    },
  },
});

const { themeFrom, watchTheme } = await import("./theme.ts");

test("the host's color scheme picks the palette", () => {
  assert.equal(themeFrom("light"), "light");
  assert.equal(themeFrom("dark"), "dark");
  assert.equal(themeFrom("light dark"), "dark");
  assert.equal(themeFrom(""), "light");
});

test("the theme observer follows color-scheme changes, cleans up, and uses no timer", () => {
  observers.length = 0;
  mediaListeners.clear();
  scheme = "light";
  const updates: string[] = [];
  const originalInterval = globalThis.setInterval;
  const originalTimeout = globalThis.setTimeout;
  let timers = 0;
  globalThis.setInterval = (() => {
    timers += 1;
    return 0;
  }) as unknown as typeof setInterval;
  globalThis.setTimeout = (() => {
    timers += 1;
    return 0;
  }) as unknown as typeof setTimeout;
  let stop = () => {};
  let observer: FakeMutationObserver | undefined;
  try {
    stop = watchTheme(() => updates.push(themeFrom(getComputedStyle(document.documentElement).colorScheme)));
    observer = observers[0];
    assert.ok(observer);
    assert.deepEqual(observer.observed, [
      { target: documentElement, options: { attributes: true } },
      { target: head, options: { childList: true, subtree: true, characterData: true, attributes: true } },
    ]);
    assert.equal(mediaListeners.size, 1);

    scheme = "dark";
    observer.trigger();
    scheme = "light";
    for (const listener of mediaListeners) listener();
  } finally {
    stop();
    globalThis.setInterval = originalInterval;
    globalThis.setTimeout = originalTimeout;
  }
  assert.equal(observer?.disconnected, true);
  assert.equal(mediaListeners.size, 0);
  assert.deepEqual(updates, ["dark", "light"]);
  assert.equal(timers, 0);
});

test("the theme watcher source has no timer", () => {
  const source = readFileSync(new URL("./theme.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\bset(?:Interval|Timeout)\s*\(/);
});
