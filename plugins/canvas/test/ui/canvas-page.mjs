// Drives the canvas page in headless Chromium, outside kagan, against test/ui/stub.ts.
// Usage: node test/ui/canvas-page.mjs [section...]. Sections share nothing, so two runs can go side by side.
// Needs Playwright. Set CANVAS_UI_PLAYWRIGHT to its index.mjs path (default: a scratch install).
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const uiDir = path.join(root, "ui");
const shotDir = process.env.CANVAS_UI_SHOTS ?? path.join(root, "test/ui/screenshots");
const playwrightPath = process.env.CANVAS_UI_PLAYWRIGHT ?? "playwright";
const playwright = await import(playwrightPath.startsWith("/") ? pathToFileURL(playwrightPath).href : playwrightPath).catch((error) => {
  throw new Error(`This harness needs Playwright. Run "npm i -D playwright", or set CANVAS_UI_PLAYWRIGHT to its index.mjs. (${error.message})`);
});
// kagan draws the panel in WebKit on macOS and Linux, in Chromium on Windows: CANVAS_UI_BROWSER=webkit runs the same checks there.
// In WebKit, Playwright's own screenshot style breaks the CSP, so each "no console errors" and "saved" check that follows a screenshot fails.
const engine = playwright[process.env.CANVAS_UI_BROWSER ?? "chromium"];

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const THEMES = {
  light: `:root { color-scheme: light; --bg:#eef1f5; --surface:#e4e8ee; --raised:#d8dee7; --hover:#dde3eb; --ink:#262b36; --muted:#535c6c; --line:#d3d9e2; --accent:#9a4116; --needs:#80570a; --failed:#a62f3c; --added:#3c6a2c; --working:#285f73; }`,
  dark: `:root { color-scheme: dark; --bg:#22262f; --surface:#1c1f27; --raised:#2f3440; --hover:#272c36; --ink:#e5e9f0; --muted:#a7afbf; --line:#353b48; --accent:#f0905f; --needs:#ebc874; --failed:#ec959c; --added:#a8c98e; --working:#8fc7d6; }`,
};

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8" };

// kagan writes a PNG to the clipboard on macOS and Windows only, so the page picks that one row by user agent.
const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const LINUX_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)";

function serve(theme) {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    res.setHeader("Content-Security-Policy", CSP);
    if (url.pathname === "/favicon.ico") return void res.writeHead(204).end();
    if (url.pathname === "/__kagan/theme.css") {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return void res.end(THEMES[theme]);
    }
    const file = path.join(uiDir, url.pathname === "/" ? "index.html" : url.pathname);
    if (!file.startsWith(uiDir + path.sep) || !fs.existsSync(file)) return void res.writeHead(404).end();
    res.setHeader("Content-Type", TYPES[path.extname(file)] ?? "application/octet-stream");
    res.end(fs.readFileSync(file));
  });
}

const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-ui-stub-"));
await esbuild.build({ entryPoints: [path.join(root, "test/ui/stub.ts")], bundle: true, format: "iife", target: "es2022", outfile: path.join(stubDir, "stub.js") });
const stubJs = fs.readFileSync(path.join(stubDir, "stub.js"), "utf8");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function openPage(browser, theme, { pushContext = true, coarse = false, motion = false, seed, userAgent = MAC_UA, expectName = true, holdOpen = false, holdContext = false, failOpen, failMathOnce = false } = {}) {
  const server = serve(theme);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, colorScheme: theme, userAgent, reducedMotion: motion ? "no-preference" : "reduce" });
  const page = await context.newPage();
  const problems = [];
  const fonts = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" || /Content Security Policy|Refused/.test(msg.text())) problems.push(msg.text());
  });
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  page.on("response", (res) => {
    if (res.url().endsWith(".woff2")) fonts.push(res.status());
  });
  if (seed) await page.addInitScript(`window.__seed = ${JSON.stringify(seed)};`);
  await page.addInitScript({ content: stubJs });
  if (holdOpen) await page.addInitScript(() => window.kaganStub.holdNext("open"));
  if (holdContext) await page.addInitScript(() => window.kaganStub.holdNext("context"));
  if (failOpen !== undefined) await page.addInitScript((message) => window.kaganStub.failNext("open", message), failOpen);
  if (failMathOnce) {
    let failed = false;
    await page.route("**/katex.css", (route) => {
      if (failed) return route.continue();
      failed = true;
      return route.abort();
    });
  }
  // A touch screen: the page reads "(pointer: coarse)" as matching. Set before the page loads.
  if (coarse) {
    await page.addInitScript(() => {
      const real = window.matchMedia.bind(window);
      window.matchMedia = (query) =>
        query === "(pointer: coarse)" ? { matches: true, media: query, addEventListener() {}, removeEventListener() {} } : real(query);
    });
  }
  const headers = { value: "" };
  page.on("response", (res) => {
    if (res.url() === `http://127.0.0.1:${port}/`) headers.value = res.headers()["content-security-policy"] ?? "";
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  // A reopened panel gets no push: the page must ask for the thread on screen itself.
  if (pushContext) await page.evaluate(() => window.dispatchEvent(new CustomEvent("kagan", { detail: { push: "context", threadId: "thr_here", projectId: "p1" } })));
  await page.waitForSelector("svg.cv-svg");
  if (expectName) await page.waitForFunction(() => (document.querySelector(".cv-name")?.textContent ?? "").length > 0);
  await frames(page);
  return { server, context, page, problems, fonts, headers };
}

const boxCount = (page) => page.locator("svg.cv-svg [data-id]").count();
/** Two frames: layout and the ResizeObserver that follows it have both run. */
const frames = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
const pressed = (page) => page.evaluate(() => [...document.querySelectorAll(".cv-toolbar [aria-pressed='true']")].map((b) => b.getAttribute("aria-label")));
const zoomLabel = (page) => page.locator(".cv-zoom").innerText();
async function drag(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}
// A draw ends by returning to Select once the plugin confirms it. Wait for that, so a key pressed
// next is not undone by the late confirmation.
async function waitCount(page, n) {
  await page.waitForFunction((count) => document.querySelectorAll("svg.cv-svg [data-id]").length === count, n, { timeout: 4000 });
  // A draw returns to Select only after the plugin confirmed it and assigned the new id.
  await page.waitForFunction(() => document.querySelector("[aria-label='Selection']")?.getAttribute("aria-pressed") === "true");
  await frames(page);
}
const BOX_A = { from: { x: 300, y: 250 }, to: { x: 420, y: 330 } };
const BOX_B = { from: { x: 600, y: 250 }, to: { x: 720, y: 330 } };

async function drawDiagram(page) {
  await page.mouse.click(200, 620); // empty canvas: focus the page, clear selection
  await page.keyboard.press("r");
  await drag(page, BOX_A.from, BOX_A.to);
  await waitCount(page, 1).catch(async (error) => {
    const state = await page.evaluate(() => ({ active: document.activeElement?.tagName + "." + document.activeElement?.className, count: document.querySelectorAll("svg.cv-svg [data-id]").length, pressed: [...document.querySelectorAll(".cv-toolbar [aria-pressed='true']")].map((b) => b.getAttribute("aria-label")) }));
    throw new Error(`box not drawn: ${JSON.stringify(state)} ${error.message.slice(0, 80)}`);
  });
  await page.keyboard.press("r");
  await drag(page, BOX_B.from, BOX_B.to);
  await waitCount(page, 2).catch(async (error) => {
    const state = await page.evaluate(() => ({ active: document.activeElement?.tagName + "." + document.activeElement?.className, count: document.querySelectorAll("svg.cv-svg [data-id]").length, pressed: [...document.querySelectorAll(".cv-toolbar [aria-pressed='true']")].map((b) => b.getAttribute("aria-label")), at: document.elementFromPoint(600, 250)?.tagName }));
    throw new Error(`second box not drawn: ${JSON.stringify(state)} ${error.message.slice(0, 80)}`);
  });
  await page.keyboard.press("a");
  await drag(page, { x: 360, y: 290 }, { x: 660, y: 290 });
  await waitCount(page, 3);
  await page.keyboard.press("Enter");
  await page.waitForSelector("textarea.cv-editor");
  await page.waitForFunction(() => document.activeElement?.classList.contains("cv-editor"));
  await page.keyboard.type("yes");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => [...document.querySelectorAll("svg.cv-svg text")].some((t) => t.textContent === "yes"));
  await page.mouse.click(200, 620);
}

async function functional(browser) {
  const { server, context, page, problems, fonts, headers } = await openPage(browser, "light");
  try {
    const katexBefore = await page.evaluate(() => document.querySelector("#katex-css") === null);
    check("d. the math stylesheet waits until a visual needs it", katexBefore);
    await page.mouse.click(200, 620);
    const keyTools = [
      ["r", "Rectangle"],
      ["a", "Arrow"],
      ["l", "Line"],
      ["p", "Draw"],
      ["t", "Text"],
      ["e", "Eraser"],
      ["h", "Hand (panning tool)"],
      ["v", "Selection"],
    ];
    for (const [key, label] of keyTools) {
      await page.keyboard.press(key);
      const now = await pressed(page);
      check(`b. key ${key.toUpperCase()} picks ${label}`, now.includes(label), now.join(","));
    }
    const lockLabel = "Keep selected tool active after drawing";
    const lockOn = () => page.locator(`[aria-label='${lockLabel}']`).getAttribute("aria-pressed");
    const before = await lockOn();
    await page.keyboard.press("q");
    const mid = await lockOn();
    await page.keyboard.press("q");
    const after = await lockOn();
    check("b. key Q toggles keep-tool", before === "false" && mid === "true" && after === "false", `${before}→${mid}→${after}`);
    await page.keyboard.press("Meta+=");
    const zoomed = await zoomLabel(page);
    await page.keyboard.press("Shift+Digit1");
    const fitted = await zoomLabel(page);
    check("b. Shift+1 zooms to fit (zoom label goes back to 100% on an empty canvas)", zoomed === "110%" && fitted === "100%", `${zoomed} then ${fitted}`);

    await page.keyboard.press("v");
    await page.keyboard.press("r");
    await drag(page, BOX_A.from, BOX_A.to);
    await waitCount(page, 1);
    check("c. drawing a box adds one element", (await boxCount(page)) === 1);
    await page.keyboard.press("Meta+z");
    await waitCount(page, 0);
    check("c. Cmd+Z removes the box", (await boxCount(page)) === 0);
    await drawDiagram(page);
    check("c. box, box, arrow and label are drawn", await page.evaluate(() => document.querySelectorAll("svg.cv-svg [data-id]").length === 3));
    await page.keyboard.press("Meta+z");
    await page.waitForFunction(() => ![...document.querySelectorAll("svg.cv-svg text")].some((t) => t.textContent === "yes"));
    check("c. Cmd+Z removes only the arrow label", (await boxCount(page)) === 3);

    await page.keyboard.press("v");
    await page.mouse.click(360, 290);
    await page.keyboard.press("Meta+d");
    await waitCount(page, 4);
    check("b. Cmd+D duplicates the selection", (await boxCount(page)) === 4);
    // The copy is the last box in the drawing, and it is the one selected.
    const lastX = () => page.evaluate(() => {
      const boxes = [...document.querySelectorAll("svg.cv-svg g[data-id][transform]")];
      const match = /translate\(([-\d.]+)/.exec(boxes.at(-1).getAttribute("transform"));
      return Number(match[1]);
    });
    const xBefore = await lastX();
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction((before) => {
      const boxes = [...document.querySelectorAll("svg.cv-svg g[data-id][transform]")];
      const match = /translate\(([-\d.]+)/.exec(boxes.at(-1).getAttribute("transform"));
      return Number(match[1]) !== before;
    }, xBefore);
    await frames(page);
    const xAfter = await lastX();
    check("b. arrow keys nudge the selection by 1", xAfter - xBefore === 1, `${xBefore}→${xAfter}`);
    await page.keyboard.press("Delete");
    await waitCount(page, 3);
    check("b. Delete removes the selection", (await boxCount(page)) === 3);

    // Undo the nudge and the deletion. Then Cmd+A and Delete empty the canvas.
    await page.keyboard.press("Meta+z");
    await page.keyboard.press("Meta+z");
    await waitCount(page, 4);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+a");
    await page.keyboard.press("Delete");
    await waitCount(page, 0);
    check("b. Cmd+A then Delete empties the canvas", (await boxCount(page)) === 0);

    await drawDiagram(page);
    await page.locator("[aria-label='Main menu']").click();
    await page.getByRole("menuitem", { name: "Copy as image" }).click();
    await page.waitForFunction(() => window.kaganStub.pngParts().some((part) => part.last), null, { timeout: 8000 });
    const parts = await page.evaluate(() => window.kaganStub.pngParts());
    const joined = parts.map((p) => p.data).join("");
    const bytes = Buffer.from(joined, "base64");
    const isPng = bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    const ordered = parts.every((p, i) => p.index === i) && parts.at(-1).last && parts.slice(0, -1).every((p) => !p.last);
    check("f. Copy as image sends a PNG in ordered pieces", isPng && ordered, `${parts.length} piece(s), ${bytes.length} bytes`);

    // A sticky note is the way to talk back: typing it tells the thread, changing it tells it again.
    const noted = () => page.evaluate(() => window.kaganStub.noted());
    await page.locator("[aria-label='Sticky note']").click();
    await page.mouse.click(700, 460);
    await page.waitForFunction(() => document.activeElement?.classList.contains("cv-editor"));
    await page.keyboard.type("Tidy the labels");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => window.kaganStub.noted().length === 1, null, { timeout: 4000 });
    check("f. a new sticky note goes to the thread", (await noted())[0] === "Tidy the labels", JSON.stringify(await noted()));
    const noteToast = await page.locator(".cv-toast", { hasText: "Sent to the agent" }).innerText();
    check("f. the page says the note was sent", /Sent to the agent/.test(noteToast), noteToast);
    const noteId = await page.evaluate(() => Object.values(window.kaganStub.docs()).flatMap((d) => d.elements).find((e) => e.type === "note").id);
    const noteBox = await page.locator(`svg.cv-svg [data-id="${noteId}"]`).first().boundingBox();
    const noteAt = [noteBox.x + noteBox.width / 2, noteBox.y + noteBox.height / 2];
    await page.mouse.dblclick(...noteAt);
    await page.waitForFunction(() => document.activeElement?.classList.contains("cv-editor"));
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => window.kaganStub.noted().length === 2, null, { timeout: 4000 });
    await page.mouse.dblclick(...noteAt);
    await page.waitForFunction(() => document.activeElement?.classList.contains("cv-editor"));
    await page.keyboard.press("Escape");
    await frames(page);
    check("f. a changed note goes again, an unchanged one does not", (await noted()).length === 2 && (await noted())[1].includes("!"), JSON.stringify(await noted()));
    const corners = await page.evaluate(() => {
      const at = (selector) => document.querySelector(selector).getBoundingClientRect();
      const [name, undo, zoom, root] = [at(".cv-name"), at("[aria-label='Undo']"), at(".cv-end"), at(".cv-root")];
      return { undoAfterName: undo.left >= name.right && undo.left - name.right < 24 && undo.top < 60, zoomRight: root.right - zoom.right <= 16 && zoom.top < 60 };
    });
    const bar = () => page.evaluate(() => {
      const [tools, dock, root] = [".cv-toolbar", ".cv-dock", ".cv-root"].map((selector) => document.querySelector(selector).getBoundingClientRect());
      return { center: Math.abs(tools.left + tools.right - root.left - root.right) <= 2, bottom: root.bottom - tools.bottom <= 13, dock: dock.height };
    });
    const openBar = await bar();
    await page.locator("[aria-label='Hide tools']").click();
    const foldedBar = await bar();
    await page.keyboard.press("p");
    const foldedTool = await page.locator("[aria-label='Show tools']").getAttribute("title");
    await page.locator("[aria-label='Show tools']").click();
    check("f. the toolbar sits bottom center, folds without moving the drawing, and keys still work", openBar.center && openBar.bottom && foldedBar.center && foldedBar.dock === openBar.dock && /Draw/.test(foldedTool) && (await pressed(page)).includes("Draw"), JSON.stringify({ openBar, foldedBar, foldedTool }));
    await page.keyboard.press("v");
    check("f. undo sits beside the name, and zoom in the top right corner", corners.undoAfterName && corners.zoomRight, JSON.stringify(corners));

    await page.locator("[aria-label='Main menu']").click();
    await page.getByRole("menuitem", { name: "Delete this canvas" }).click();
    const askedOnce = await page.getByRole("alertdialog").count();
    await page.getByRole("button", { name: "Keep canvas" }).click();
    const kept = await page.evaluate(() => Object.keys(window.kaganStub.docs()).includes("Main"));
    check("f. Delete asks, and Keep canvas leaves it", askedOnce === 1 && kept);

    await page.evaluate(() => document.fonts.load("500 16px Nunito"));
    const fontOk = await page.evaluate(() => [...document.fonts].some((f) => f.family.includes("Nunito") && f.status === "loaded"));
    check("d. Nunito loads from the page", fontOk && fonts.includes(200), `font responses=${fonts.join(",") || "none"}`);
    check("d. the page sends the CSP the brief asks for", headers.value === CSP, headers.value === CSP ? "" : headers.value);
    check("d. zero CSP violations or console errors", problems.length === 0, problems.join(" | ").slice(0, 400));
  } finally {
    await context.close();
    server.close();
  }
}

async function bridge(browser) {
  const { server, context, page, problems } = await openPage(browser, "light");
  try {
    await page.evaluate(() => window.kaganStub.corruptNext("list"));
    await page.evaluate(() => window.kaganStub.push({ push: "changed", name: "Other", rev: 1 }));
    const refused = await page.waitForFunction(() => document.body.innerText.includes("does not understand"), null, { timeout: 4000 }).then(() => true, () => false);
    check("j. a reply that does not fit the protocol fails its call with a message", refused);
    await page.evaluate(() => window.kaganStub.clearCalls());
    await page.evaluate(() => window.kaganStub.push({ push: "changed", name: 5, rev: "x" }));
    await frames(page);
    const after = await page.evaluate(() => window.kaganStub.calls());
    check("j. a push that does not fit causes no call", after.length === 0, JSON.stringify(after));
    check("j. malformed replies and pushes cause no page errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

async function panel(browser) {
  {
    const { server, context, page, problems } = await openPage(browser, "light", { pushContext: false });
    try {
      const opened = () => page.evaluate(() => window.kaganStub.opened());
      await page.waitForFunction(() => window.kaganStub.opened().includes("thr_here"), null, { timeout: 4000 }).catch(() => {});
      check("h. a reopened page with no context push opens the canvas of the thread on screen", (await opened()).includes("thr_here"), JSON.stringify(await opened()));
      const calls = await page.evaluate(() => window.kaganStub.calls());
      check("h. opening the panel asks for the thread's canvas once, with no list call from the mount", (await opened()).length === 1 && calls.filter((c) => c === "open").length === 1 && calls.filter((c) => c === "list").length === 1, `${JSON.stringify(await opened())} ${calls.join(",")}`);
      check("h. reopened page has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
  {
    const { server, context, page, problems } = await openPage(browser, "light");
    try {
      // Wait for the empty canvas to load first, so the first fit has happened before the agent edits.
      await page.waitForSelector(".cv-empty-line");
      await frames(page);
      // The person pans away first. Then the agent's work lands far outside the view, and the page must bring it back.
      await page.mouse.move(600, 400);
      await page.mouse.wheel(0, 300);
      await frames(page);
      await page.evaluate(() => window.kaganStub.agentEdit("Main", [{ op: "add", element: { type: "box", x: 4000, y: 3000, w: 160, h: 80, label: "agent" } }]));
      await page.waitForFunction(() => document.querySelectorAll("svg.cv-svg [data-id]").length === 1, null, { timeout: 4000 });
      await frames(page);
      await frames(page);
      const inside = await page.evaluate(() => {
        const frame = document.querySelector("svg.cv-svg").getBoundingClientRect();
        const box = document.querySelector("svg.cv-svg [data-id]").getBoundingClientRect();
        return { ok: box.left >= frame.left && box.right <= frame.right && box.top >= frame.top && box.bottom <= frame.bottom, box: [box.left, box.top, box.right, box.bottom].map(Math.round), frame: [frame.left, frame.top, frame.right, frame.bottom].map(Math.round) };
      });
      check("h. an agent edit far off screen is brought into view", inside.ok, JSON.stringify({ box: inside.box, frame: inside.frame }));
      check("h. the agent-edit reveal has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
  {
    const { server, context, page, problems } = await openPage(browser, "light");
    try {
      await page.setViewportSize({ width: 360, height: 760 });
      await frames(page);
      const line = await page.locator(".cv-empty-line").first().innerText();
      check("i. the empty canvas names ⌘ and no longer says pinch", line.includes("⌘") && !/pinch/i.test(line), line);
      check("i. the empty-state copy has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
}

const chrome = (page) =>
  page.evaluate(() => {
    const height = (selector) => Math.round(document.querySelector(selector)?.getBoundingClientRect().height ?? -1);
    return { tool: height(".cv-toolbar .cv-btn"), zoom: height(".cv-zoom") };
  });
const view = (page) =>
  page.evaluate(() => {
    const svg = document.querySelector("svg.cv-svg");
    const [x, y, w] = (svg.getAttribute("viewBox") ?? "0 0 0 0").split(" ").map(Number);
    const frame = svg.getBoundingClientRect();
    return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100, scale: Math.round((frame.width / w) * 1000) / 1000, zoom: document.querySelector(".cv-zoom")?.innerText ?? "", frameH: Math.round(frame.height), topH: Math.round(document.querySelector(".cv-top")?.getBoundingClientRect().height ?? 0), dockH: Math.round(document.querySelector(".cv-dock")?.getBoundingClientRect().height ?? 0) };
  });

async function reconciliation(browser) {
  const seed = {
    Main: [{ op: "add", element: { type: "box", x: 300, y: 200, w: 160, h: 80, label: "main" } }],
    A: [{ op: "add", element: { type: "box", x: 300, y: 200, w: 160, h: 80, label: "A" } }],
    B: [{ op: "add", element: { type: "box", x: 300, y: 200, w: 160, h: 80, label: "B" } }],
  };
  const { server, context, page, problems } = await openPage(browser, "light", { seed });
  try {
    await page.evaluate(() => window.kaganStub.clearCalls());
    await page.evaluate(() => window.kaganStub.push({ push: "changed", name: "Main", rev: 9 }));
    await page.waitForFunction(() => window.kaganStub.calls().includes("open"), null, { timeout: 4000 });
    await frames(page);
    const changedCalls = await page.evaluate(() => window.kaganStub.calls());
    check("h. an agent change push reloads the open canvas without listing the canvases", changedCalls.join(",") === "open", changedCalls.join(","));
    // Hold A's open answer, pick B, then let A's older answer arrive.
    await page.evaluate(() => window.kaganStub.clearCalls());
    await page.evaluate(() => window.kaganStub.holdNext("open"));
    await page.locator("[aria-label='Main menu']").click();
    await page.getByRole("menuitem", { name: "A", exact: true }).click();
    await page.waitForFunction(() => window.kaganStub.heldCount() === 1);
    await page.locator("[aria-label='Main menu']").click();
    await page.getByRole("menuitem", { name: "B", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".cv-name")?.textContent === "B");
    await page.evaluate(() => window.kaganStub.releaseHeld());
    await frames(page);
    const name = await page.evaluate(() => document.querySelector(".cv-name")?.textContent);
    check("h. a late answer for the previous canvas does not replace the current one", name === "B", name ?? "no name");

    // A failed save shows why, and the page reloads the canvas the plugin really kept.
    await page.evaluate(() => window.kaganStub.failNext("apply", "disk full"));
    await page.mouse.click(800, 500);
    await page.keyboard.press("r");
    await drag(page, { x: 500, y: 450 }, { x: 620, y: 530 });
    await page.waitForFunction(() => document.querySelector(".cv-toast-error")?.textContent?.includes("disk full"), null, { timeout: 4000 });
    await page.waitForFunction(() => document.querySelectorAll("svg.cv-svg [data-id]").length === 1, null, { timeout: 4000 });
    const error = await page.locator(".cv-toast-error").innerText();
    check("h. a failed save says why and the canvas returns to what the plugin kept", /Couldn't save the canvas/.test(error) && /disk full/.test(error), error);
    check("h. reconciliation has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

async function sizing(browser) {
  {
    const { server, context, page, problems } = await openPage(browser, "light");
    try {
      await page.waitForSelector(".cv-toolbar");
      const wide = await chrome(page);
      await page.setViewportSize({ width: 600, height: 760 });
      await frames(page);
      await frames(page);
      const narrow = await chrome(page);
      check("a. a 600 px panel with a mouse keeps the desktop control sizes", JSON.stringify(narrow) === JSON.stringify(wide), `wide ${JSON.stringify(wide)} · 600 px ${JSON.stringify(narrow)}`);
      check("a. the 600 px mouse panel has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
  {
    const { server, context, page, problems } = await openPage(browser, "light");
    try {
      await page.setViewportSize({ width: 280, height: 760 });
      await page.waitForSelector(".cv-empty-line");
      await frames(page);
      await page.evaluate(() => { window.__overflow = null; });
      const fits = await page.evaluate(() => {
        const inside = (el) => { const r = el.getBoundingClientRect(); return r.left >= -0.5 && r.right <= innerWidth + 0.5; };
        const tools = [...document.querySelectorAll(".cv-toolbar .cv-btn")];
        const top = [...document.querySelectorAll(".cv-top-row button")];
        const root = document.querySelector(".cv-root").getBoundingClientRect();
        const zoom = document.querySelector(".cv-end").getBoundingClientRect();
        const name = document.querySelector(".cv-name").getBoundingClientRect();
        return {
          root: document.documentElement.scrollWidth <= innerWidth,
          tools: tools.length > 0 && tools.every(inside),
          top: top.length > 0 && top.every(inside),
          zoomGap: root.right - zoom.right >= 8 && zoom.left >= root.left,
          name: name.width >= 20,
          empty: [...document.querySelectorAll(".cv-empty > *")].every(inside),
        };
      });
      await page.locator("[aria-label='Main menu']").click();
      await page.waitForSelector("#canvas-menu");
      const menu = await page.evaluate(() => { const r = document.querySelector("#canvas-menu").getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; });
      await page.keyboard.press("Escape");
      check("k. a 280 px panel keeps every primary control inside and its menu on screen", Object.values(fits).every(Boolean) && menu, JSON.stringify({ ...fits, menu }));
      check("k. the 280 px panel has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
  {
    const { server, context, page, problems } = await openPage(browser, "light", { coarse: true });
    try {
      const coarse = await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches);
      check("b. the touch test really reports a coarse pointer", coarse);
      await page.setViewportSize({ width: 600, height: 760 });
      await frames(page);
      await frames(page);
      const touch = await chrome(page);
      check("b. a touch screen in a 600 px panel gets the big targets", touch.tool === 44 && touch.zoom === 44, JSON.stringify(touch));
      check("b. the touch panel has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
}

const sameView = (a, b) => a.x === b.x && a.y === b.y && a.scale === b.scale && a.zoom === b.zoom;

/** Waits until the panel's frame and fit stop changing, so a snapshot is not taken mid-settle. */
async function stableView(page) {
  let last = await view(page);
  for (let i = 0; i < 20; i++) {
    await frames(page);
    const next = await view(page);
    if (sameView(last, next)) return next;
    last = next;
  }
  return last;
}

async function narrowDraw(browser, { coarse = false } = {}) {
  const where = coarse ? "600 px touch panel" : "600 px panel";
  const { server, context, page, problems } = await openPage(browser, "light", { coarse });
  try {
    await page.setViewportSize({ width: 600, height: 760 });
    await page.waitForSelector(".cv-empty-line");
    await frames(page);
    await page.mouse.click(300, 300); // empty canvas: focus the page, clear selection
    await page.keyboard.press("r");
    await frames(page);
    const before = await view(page);
    await page.screenshot({ path: path.join(shotDir, `narrow-600-before-draw${coarse ? "-touch" : ""}.png`) });
    await page.evaluate(() => {
      window.kaganStub.clearCalls();
      window.__viewLog = [];
      const svg = document.querySelector("svg.cv-svg");
      new MutationObserver(() => window.__viewLog.push(svg.getAttribute("viewBox"))).observe(svg, { attributes: true });
    });
    await drag(page, { x: 150, y: 220 }, { x: 260, y: 300 });
    await waitCount(page, 1);
    const after = await view(page);
    const calls = await page.evaluate(() => window.kaganStub.calls());
    const moves = await page.evaluate(() => window.__viewLog);
    await page.screenshot({ path: path.join(shotDir, `narrow-600-after-draw${coarse ? "-touch" : ""}.png`) });
    const detail = `before ${JSON.stringify(before)} · after ${JSON.stringify(after)} · view changes ${moves.length} · calls ${calls.join(",")}`;
    check(`k. drawing a box in a ${where} does not move or re-center the view`, sameView(before, after), detail);
    check("k. the page does not refetch its own box", !calls.includes("open") && !calls.includes("list"), calls.join(","));
    // An arrow selects a row of options a box does not have, so the dock grows once the arrow is drawn.
    await page.keyboard.press("a");
    await frames(page);
    const beforeArrow = await view(page);
    await page.evaluate(() => {
      window.kaganStub.clearCalls();
      window.__viewLog = [];
    });
    await drag(page, { x: 330, y: 250 }, { x: 450, y: 250 });
    await waitCount(page, 2);
    const afterArrow = await view(page);
    const arrowCalls = await page.evaluate(() => window.kaganStub.calls());
    check(`k. drawing an arrow in a ${where} does not move or re-center the view`, sameView(beforeArrow, afterArrow), `before ${JSON.stringify(beforeArrow)} · after ${JSON.stringify(afterArrow)} · calls ${arrowCalls.join(",")}`);
    check(`k. drawing in a ${where} has no console errors`, problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

async function savedDrag(browser, width) {
  const seed = { Main: [{ op: "add", element: { type: "box", x: 400, y: 200, w: 160, h: 100, label: "saved" } }] };
  const { server, context, page, problems } = await openPage(browser, "light", { seed });
  try {
    await page.setViewportSize({ width, height: 760 });
    await page.waitForFunction(() => document.querySelectorAll("svg.cv-svg [data-id]").length >= 1, null, { timeout: 4000 }).catch(async (error) => {
      const state = await page.evaluate(() => ({ count: document.querySelectorAll("svg.cv-svg [data-id]").length, svg: document.querySelector("svg.cv-svg")?.innerHTML.slice(0, 300) ?? null, calls: window.kaganStub?.calls() ?? null }));
      throw new Error(`seeded box not shown: ${JSON.stringify(state).slice(0, 600)} ${problems.join(" | ").slice(0, 300)} ${error.message.slice(0, 80)}`);
    });
    const before = await stableView(page);
    const onScreen = await page.evaluate(() => {
      const frame = document.querySelector("svg.cv-svg").getBoundingClientRect();
      const box = document.querySelector("svg.cv-svg [data-id]").getBoundingClientRect();
      return box.left >= frame.left && box.right <= frame.right && box.top >= frame.top && box.bottom <= frame.bottom;
    });
    check(`k. a saved drawing is fitted on screen after the panel is ${width} px`, onScreen, JSON.stringify(before));
    const grab = await page.evaluate(() => {
      const r = document.querySelector("svg.cv-svg [data-id]").getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      return { x, y, onBox: document.elementFromPoint(x, y)?.closest("[data-id]") !== null };
    });
    await page.evaluate(() => window.kaganStub.clearCalls());
    await drag(page, { x: grab.x, y: grab.y }, { x: grab.x + 60, y: grab.y });
    const after = await stableView(page);
    const calls = await page.evaluate(() => window.kaganStub.calls());
    check(`k. dragging a saved box in a ${width} px panel does not move the view`, grab.onBox && sameView(before, after), `pressed on box ${grab.onBox} · before ${JSON.stringify(before)} · after ${JSON.stringify(after)} · calls ${calls.join(",")}`);
    check(`k. the saved-box drag in a ${width} px panel has no console errors`, problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

async function undoDraw(browser) {
  const { server, context, page, problems } = await openPage(browser, "light");
  try {
    await page.setViewportSize({ width: 600, height: 760 });
    await page.waitForSelector(".cv-empty-line");
    await frames(page);
    await page.mouse.click(300, 300);
    await page.keyboard.press("r");
    await frames(page);
    await drag(page, { x: 150, y: 220 }, { x: 260, y: 300 });
    await waitCount(page, 1);
    const before = await view(page);
    await page.evaluate(() => window.kaganStub.clearCalls());
    await page.locator("[aria-label='Undo']").click();
    await page.waitForFunction(() => document.querySelectorAll("svg.cv-svg [data-id]").length === 0, null, { timeout: 4000 });
    const after = await stableView(page);
    const calls = await page.evaluate(() => window.kaganStub.calls());
    check("k. undoing a box in a 600 px panel does not move the view", sameView(before, after), `before ${JSON.stringify(before)} · after ${JSON.stringify(after)} · calls ${calls.join(",")}`);
    check("k. undo asks the plugin once and does not refetch", calls.join(",") === "undo", calls.join(","));
    check("k. undo in a 600 px panel has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

async function screenshots(browser, theme) {
  fs.mkdirSync(shotDir, { recursive: true });
  const { server, context, page, problems } = await openPage(browser, theme);
  try {
    await page.screenshot({ path: path.join(shotDir, `empty-${theme}.png`) });
    await drawDiagram(page);
    await page.screenshot({ path: path.join(shotDir, `diagram-${theme}.png`) });
    // A selected box shows the drawing style under the menu: the layout this check was made for.
    await page.locator("svg.cv-svg [data-id]").first().click();
    await frames(page);
    await page.screenshot({ path: path.join(shotDir, `selected-${theme}.png`) });
    await page.locator("[aria-label='Main menu']").click();
    await page.screenshot({ path: path.join(shotDir, `menu-${theme}.png`) });
    check(`e. screenshots saved (${theme})`, true, shotDir);
    check(`e. no console errors while drawing (${theme})`, problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

async function states(browser, theme) {
  fs.mkdirSync(shotDir, { recursive: true });
  {
    const { server, context, page, problems } = await openPage(browser, theme, { pushContext: false, holdOpen: true, expectName: false });
    try {
      await page.waitForFunction(() => document.querySelector(".cv-empty-title")?.textContent === "Opening canvas…", null, { timeout: 4000 });
      await page.screenshot({ path: path.join(shotDir, `loading-${theme}.png`) });
      check(`r. loading state saved (${theme})`, problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
  {
    const { server, context, page, problems } = await openPage(browser, theme, { pushContext: false, failOpen: "disk full", expectName: false });
    try {
      await page.waitForFunction(() => document.querySelector(".cv-error .cv-empty-title")?.textContent === "Couldn't open this canvas", null, { timeout: 4000 });
      await page.screenshot({ path: path.join(shotDir, `error-${theme}.png`) });
      check(`r. error state saved (${theme})`, problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
  {
    const { server, context, page, problems } = await openPage(browser, theme);
    try {
      await page.setViewportSize({ width: 280, height: 760 });
      await page.waitForSelector(".cv-name");
      await frames(page);
      await page.screenshot({ path: path.join(shotDir, `narrow-280-${theme}.png`) });
      check(`k. narrow 280 screenshot saved (${theme})`, problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
}

const ITEMS = [
  { op: "add", as: "plan", element: { type: "card", title: "Release plan", x: 0, y: 0, card: { type: "plan", steps: [{ text: "Read the logs", state: "done", note: "12 files" }, { text: "Fix the job", state: "doing" }, { text: "Ship it" }], assumptions: ["CI is green"] } } },
  { op: "add", as: "ask", element: { type: "card", title: "Which store?", near: { id: "plan", side: "below" }, card: { type: "decision", question: "Where do we keep the data?", options: [{ id: "pg", label: "Postgres", detail: "Needs a server" }, { id: "lite", label: "SQLite", reversible: false }], recommend: "lite", why: "One file, no server.", blocking: true } } },
  { op: "add", element: { type: "card", title: "Cause", near: { id: "ask", side: "below" }, card: { type: "finding", claim: "The queue drops jobs", evidence: [{ kind: "observed", text: "log line 42" }, { kind: "claim", text: "a race, I think" }] } } },
  { op: "add", as: "page", element: { type: "visual", title: "Free page", x: 480, y: 0, w: 460, css: ".hero{background:linear-gradient(90deg,#7c3aed,#06b6d4);color:white;padding:18px;border-radius:10px}", html: '<style>.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px}</style><div class="hero" style="font-size:22px">Any HTML</div><div class="grid"><x-code lang="ts">const a: number = 1;\nexport default a;</x-code><x-math block>\\int_0^1 x^2 dx = \\frac{1}{3}</x-math></div><p><input name="who" value="Al"> <button data-action="go" data-value="7">Go</button> <button data-toggle="#more">More</button></p><div id="more" hidden>Hidden part</div><img src="https://example.com/a.png"><script>window.__pwned = 1</script><b onclick="window.__pwned = 2">bold</b>' } },
  { op: "add", element: { type: "visual", near: { id: "page", side: "below" }, w: 460, html: '<x-md># Notes\n\n- one **bold**\n- two</x-md><x-mermaid>flowchart LR\n  A[Read logs] --&gt; B{Broken?}\n  B --&gt;|yes| C[Fix it]</x-mermaid><x-vega>{"mark":"bar","height":120,"data":{"values":[{"k":"a","v":3},{"k":"b","v":7},{"k":"c","v":5}]},"encoding":{"x":{"field":"k"},"y":{"field":"v","type":"quantitative"}}}</x-vega><x-image file="shot.png" alt="red"></x-image><x-math>e^{i\\pi}</x-math>' } },
  { op: "add", element: { type: "note", x: 700, y: 40, text: "Make this title smaller", color: "yellow" } },
  { op: "add", element: { type: "path", points: [[500, 50], [560, 20], [660, 40], [640, 90], [520, 90], [500, 50]], color: "red" } },
  { op: "add", element: { type: "box", x: 1040, y: 60, w: 160, h: 80, label: "worker" } },
  { op: "add", element: { type: "arrow", x1: 0, y1: 0, x2: 0, y2: 0, from: "b8", to: "page" } },
];

async function items(browser, theme) {
  const { server, context, page } = await openPage(browser, theme, { seed: { Main: ITEMS } });
  const doc = () => page.evaluate(() => window.kaganStub.docs().Main);
  const element = async (id) => (await doc()).elements.find((e) => e.id === id);
  /** Text of a visual, through its shadow root. */
  const inside = (id, selector) => page.locator(`.cv-item[data-id="${id}"] ${selector}`);
  try {
    await inside("v5", "x-vega svg").waitFor({ timeout: 15000 });
    await inside("v5", "x-mermaid svg").waitFor({ timeout: 15000 });
    await inside("v4", "x-code .shiki").waitFor();
    await inside("v5", "x-image img").waitFor();
    await inside("v5", "x-math .katex").waitFor();
    check(`m. math loads its own stylesheet only when needed (${theme})`, await page.evaluate(() => Boolean(document.querySelector("#katex-css")?.sheet)));
    await page.waitForTimeout(600);
    await page.keyboard.press("Shift+Digit1");
    await frames(page);
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, `items-${theme}.png`) });
    const errors = await page.locator(".cv-block-error").allInnerTexts();
    check(`m. every block draws (${theme})`, errors.length === 0, errors.join(" | "));
    const mermaidText = await inside("v5", "x-mermaid svg").innerText().catch(() => "") || await inside("v5", "x-mermaid svg").evaluate((el) => el.textContent);
    check(`m. a Mermaid diagram keeps its words (${theme})`, /Read logs/.test(mermaidText) && /Fix it/.test(mermaidText), mermaidText.slice(0, 80));
    const pwned = await page.evaluate(() => window.__pwned);
    const remote = await inside("v4", "img").getAttribute("src");
    check("m. scripts, handlers and remote pictures do not survive", pwned === undefined && remote === null, `${pwned} ${remote}`);
    const hero = await inside("v4", ".hero").evaluate((el) => [getComputedStyle(el).fontSize, getComputedStyle(el).backgroundImage.slice(0, 15)]);
    check("m. the agent's css and style attributes work", hero[0] === "22px" && hero[1].startsWith("linear"), hero.join(" "));
    const sizes = await page.evaluate(() => {
      const saved = window.kaganStub.docs().Main.elements;
      return [...document.querySelectorAll(".cv-item")].map((el) => [el.dataset.id, el.offsetHeight, saved.find((e) => e.id === el.dataset.id).h]);
    });
    check("m. saved heights match what is drawn", sizes.every(([, drawn, saved]) => Math.abs(drawn - saved) < 2), JSON.stringify(sizes));
    const blocks = (await doc()).elements.filter((e) => e.type === "card" || e.type === "visual");
    const overlaps = blocks.flatMap((a, i) => blocks.slice(i + 1).filter((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).map((b) => `${a.id}/${b.id}`));
    check("m. cards and visuals never overlap once measured", overlaps.length === 0, overlaps.join(" "));

    await inside("v4", "button[data-action]").click();
    await page.waitForFunction(() => window.kaganStub.presses().length > 0, null, { timeout: 2000 }).catch(() => undefined);
    const presses = await page.evaluate(() => window.kaganStub.presses());
    check("m. a button tells the agent, with its fields", presses.length === 1 && presses[0].action === "go" && presses[0].value === "7" && presses[0].fields.who === "Al", JSON.stringify(presses));
    await inside("v4", "button[data-toggle]").click();
    check("m. data-toggle shows a hidden part", await inside("v4", "#more").isVisible());
    await inside("v4", "input").click();
    await page.keyboard.type("rt");
    check("m. typing in a visual's field never picks a tool", (await inside("v4", "input").inputValue()).includes("rt") && (await pressed(page)).includes("Selection"), (await pressed(page)).join());

    await page.getByRole("button", { name: "1 card needs your answer" }).click();
    await frames(page);
    await inside("c2", "input[type=radio]").nth(1).check();
    await inside("c2", "button").getByText("Send answer").click();
    check("m. a pick that can't be undone asks again", (await inside("c2", ".cv-primary").innerText()) === "Yes, send: SQLite");
    await inside("c2", ".cv-primary").click();
    await inside("c2", "strong").getByText("Answered:").waitFor();
    check("m. the answer is saved on the card", (await element("c2")).card.answer.pick === "lite" && (await page.locator(".cv-waiting").count()) === 0);


    const apart = await page.evaluate(() => {
      const gap = () => {
        const [item, note] = ["v4", "n6"].map((id) => document.querySelector(`[data-id="${id}"]`).getBoundingClientRect());
        return note.top - item.top;
      };
      const frame = document.querySelector(".cv-frame");
      const height = frame.style.bottom;
      const was = gap();
      frame.style.bottom = "400px";
      const now = gap();
      frame.style.bottom = height;
      return Math.abs(now - was);
    });
    check("m. a note stays on its visual while the panel changes size", apart < 1, `${apart}px apart`);
    await page.mouse.click(8, 400);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+Digit1");
    await frames(page);
    const shown = await page.locator('.cv-item[data-id="v4"]').boundingBox();
    const foot = await page.evaluate(() => document.querySelector(".cv-root").getBoundingClientRect().bottom);
    await page.mouse.move(shown.x + 12, shown.y + 12);
    // Puts the visual's top left corner beside the toolbar, 30px above the bottom edge.
    await page.mouse.wheel(shown.x - 14, shown.y - (foot - 30));
    await frames(page);
    const under = await page.evaluate((y) => document.elementFromPoint(24, y)?.closest("[data-id]")?.dataset.id, foot - 24);
    const tool = await page.evaluate(() => {
      const box = document.querySelector(".cv-toolbar").getBoundingClientRect();
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest(".cv-toolbar") !== null;
    });
    await page.screenshot({ path: path.join(shotDir, "under-dock.png") });
    check("m. the drawing goes on behind the dock, and the tools stay on top", under === "v4" && tool, JSON.stringify({ under, tool }));
    await page.keyboard.press("Shift+Digit1");
    await frames(page);
    const title = await inside("v4", ".cv-item-title").boundingBox();
    const before = { v: await element("v4"), n: await element("n6"), p: await element("p7") };
    const grab = { x: title.x + 12, y: title.y + title.height / 2 };
    await drag(page, grab, { x: grab.x + 40, y: grab.y });
    await page.waitForFunction((x) => window.kaganStub.docs().Main.elements.find((e) => e.id === "v4").x !== x, before.v.x);
    const [v, n, p] = [await element("v4"), await element("n6"), await element("p7")];
    const dx = v.x - before.v.x;
    check("m. dragging a visual carries the note and the stroke on it", dx > 0 && n.x - before.n.x === dx && p.points[0][0] - before.p.points[0][0] === dx, `${dx} ${n.x - before.n.x}`);

    const count = (await doc()).elements.length;
    await page.keyboard.press("Escape");
    await page.keyboard.press("p");
    const body = await inside("c1", ".cv-item-body").boundingBox();
    await drag(page, { x: body.x + 10, y: body.y + 10 }, { x: body.x + 70, y: body.y + 30 });
    await page.waitForFunction((c) => window.kaganStub.docs().Main.elements.length === c + 1, count);
    check("m. the pen draws on top of a card", (await doc()).elements.at(-1).type === "path");
    await page.keyboard.press("n");
    await page.mouse.click(body.x + 20, body.y + body.height - 6);
    await page.waitForSelector("textarea.cv-editor");
    await page.waitForFunction(() => document.activeElement?.classList.contains("cv-editor"));
    await page.keyboard.type("why this step?");
    await page.screenshot({ path: path.join(shotDir, `items-note-${theme}.png`) });
    await page.keyboard.press("Escape");
    await page.waitForFunction((c) => window.kaganStub.docs().Main.elements.length === c + 2, count);
    check("m. a sticky note keeps the person's words", (await doc()).elements.at(-1).text === "why this step?");
    await page.screenshot({ path: path.join(shotDir, `items-after-${theme}.png`) });
  } finally {
    await context.close();
    server.close();
  }
}

const ASKING = [
  { op: "add", element: { type: "card", title: "Draft", x: 480, y: 520, card: { type: "draft", for: "Slack to Dana", text: "Docs are still in progress.\n\nI'll add the link on Thursday." } } },
  { op: "add", element: { type: "card", title: "Try the build", x: 0, y: 0, card: { type: "check", goal: "Does the new toolbar work?", items: [{ text: "Fold the toolbar", how: "The small arrow at its end" }, { text: "Draw a line" }, { text: "Undo it" }] } } },
  { op: "add", element: { type: "card", title: "Which look?", x: 480, y: 0, card: { type: "decision", question: "Which button do you like?", options: [{ id: "soft", label: "Soft", show: '<div style="padding:16px;text-align:center;background:var(--raised);border-radius:12px"><button data-action="no">Save</button></div>', pros: ["Calm"], cons: ["Easy to miss"] }, { id: "bold", label: "Bold", show: '<div style="padding:16px;text-align:center;background:var(--accent);color:var(--bg);border-radius:12px">Save</div>', pros: ["Easy to see"], cons: ["Loud"] }], recommend: "bold", why: "It is the one thing to press." } } },
  { op: "add", element: { type: "visual", title: "Before and after", x: 0, y: 460, w: 460, html: '<x-code lang="diff">--- a/tools.ts\n+++ b/tools.ts\n const at = 1;\n-const side = "left";\n+const side = "bottom";</x-code>' } },
];

async function asking(browser, theme) {
  const { server, context, page } = await openPage(browser, theme, { seed: { Main: ASKING } });
  const element = async (id) => (await page.evaluate(() => window.kaganStub.docs().Main)).elements.find((e) => e.id === id);
  const inside = (id, selector) => page.locator(`.cv-item[data-id="${id}"] ${selector}`);
  try {
    await inside("v4", "x-code .shiki").waitFor();
    check("n. the pill counts every open card", (await page.locator(".cv-waiting").innerText()) === "3 cards need your answer");
    await page.keyboard.press("Shift+Digit1");
    await frames(page);
    const tops = await inside("c3", ".cv-option").evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => [r.left, r.top]));
    check(`n. options with a picture stand side by side (${theme})`, tops.length === 2 && tops[0][1] === tops[1][1] && tops[0][0] < tops[1][0], JSON.stringify(tops));
    await page.screenshot({ path: path.join(shotDir, `compare-${theme}.png`) });
    const pressesBefore = (await page.evaluate(() => window.kaganStub.presses())).length;
    const mockup = await inside("c3", ".cv-option-show").nth(0).boundingBox();
    await page.mouse.click(mockup.x + mockup.width / 2, mockup.y + mockup.height / 2);
    check("n. a click on an option's picture picks it, and presses nothing in it", (await inside("c3", "input[type=radio]").nth(0).isChecked()) && (await page.evaluate(() => window.kaganStub.presses())).length === pressesBefore);
    await inside("c3", ".cv-primary").click();
    await inside("c3", "strong").getByText("Answered:").waitFor();
    check("n. an answered comparison keeps the picture of the pick", (await inside("c3", ".cv-option-show").count()) === 1);

    check("n. results need one tried item", await inside("c2", ".cv-primary").isDisabled());
    await inside("c2", ".cv-works").nth(0).click();
    await inside("c2", ".cv-broken").nth(1).click();
    await inside("c2", "input.cv-field").fill("no line shows");
    // The card measures itself after a short quiet spell; its frame follows that height.
    await page
      .waitForFunction(
        () => {
          const item = document.querySelector('.cv-item[data-id="c2"]')?.getBoundingClientRect();
          const outline = document.querySelector('svg.cv-svg g[pointer-events="none"] > rect[stroke="var(--accent)"]')?.getBoundingClientRect();
          return item !== undefined && outline !== undefined && Math.abs(item.bottom + 4 - outline.bottom) <= 2 && Math.abs(item.top - 4 - outline.top) <= 2;
        },
        null,
        { timeout: 4000 },
      )
      .catch(() => undefined);
    const frame = await page.evaluate(() => {
      const item = document.querySelector('.cv-item[data-id="c2"]')?.getBoundingClientRect();
      const outline = document.querySelector('svg.cv-svg g[pointer-events="none"] > rect[stroke="var(--accent)"]')?.getBoundingClientRect();
      return item && outline ? { itemBottom: Math.round(item.bottom), outlineBottom: Math.round(outline.bottom), itemTop: Math.round(item.top), outlineTop: Math.round(outline.top) } : null;
    });
    check(
      `n. the selection frame follows a card after Broken opens its field (${theme})`,
      frame !== null && Math.abs(frame.itemBottom + 4 - frame.outlineBottom) <= 2 && Math.abs(frame.itemTop - 4 - frame.outlineTop) <= 2,
      JSON.stringify(frame),
    );
    const covers = await page.evaluate(() => {
      const [panel, card] = [".cv-style > *", '.cv-item[data-id="c2"]'].map((s) => document.querySelector(s).getBoundingClientRect());
      return panel.left < card.right && card.left < panel.right && panel.top < card.bottom && card.top < panel.bottom;
    });
    check(`n. the style panel does not cover the selected card (${theme})`, !covers);
    await page.screenshot({ path: path.join(shotDir, `cards-${theme}.png`) });
    await inside("c2", ".cv-primary").click();
    await inside("c2", ".cv-step-blocked").waitFor();
    check("n. how each item went is saved on the card", JSON.stringify((await element("c2")).card.answer.results) === '[{"item":0,"works":true},{"item":1,"works":false,"note":"no line shows"}]' && (await page.locator(".cv-waiting").innerText()) === "1 card needs your answer");

    const lines = await inside("v4", "x-code .line").evaluateAll((els) => els.map((el) => [el.classList.contains("cv-added"), el.classList.contains("cv-removed"), getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)"].map(Number).join("")));
    check(`n. a diff colors whole changed lines, not its file names (${theme})`, lines.join() === "000,000,000,011,101", lines.join());

    const field = inside("c1", ".cv-draft");
    check(`n. a draft shows all its words (${theme})`, await field.evaluate((el) => el.scrollHeight <= el.clientHeight + 1));
    await field.fill("Docs are ready.");
    await page.evaluate(() => document.addEventListener("copy", () => (window.__copied = document.activeElement.value), { once: true }));
    await inside("c1", ".cv-outline").click();
    check("n. Copy takes the words as they are now", (await page.evaluate(() => window.__copied)) === "Docs are ready.");
    await page.screenshot({ path: path.join(shotDir, `draft-${theme}.png`) });
    await inside("c1", ".cv-primary").click();
    await inside("c1", ".cv-primary").getByText("Approved").waitFor();
    check("n. the approved words are saved, and stay to copy", (await element("c1")).card.answer.text === "Docs are ready." && (await field.getAttribute("readonly")) !== null && (await page.locator(".cv-waiting").count()) === 0);
  } finally {
    await context.close();
    server.close();
  }
}

/** The style panel leaves the selection free, and stays put while one of its buttons is pressed again. */
async function stylePanel(browser) {
  {
    const seed = Array.from({ length: 16 }, (_, i) => ({ op: "add", element: { type: "box", x: (i % 4) * 220, y: Math.floor(i / 4) * 150, w: 160, h: 90 } }));
    const { server, context, page } = await openPage(browser, "light", { seed: { Main: seed } });
    try {
      await page.locator("svg.cv-svg [data-id]").first().click();
      await frames(page);
      const at = await page.locator("[aria-label^='Duplicate']").boundingBox();
      for (let i = 0; i < 9; i += 1) {
        await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
        await frames(page);
      }
      // Saves land one after another behind the clicks.
      await page.waitForFunction((count) => window.kaganStub.docs().Main.elements.length >= count, seed.length + 9, { timeout: 3000 }).catch(() => undefined);
      const made = (await page.evaluate(() => window.kaganStub.docs().Main)).elements.length - seed.length;
      check("s. nine clicks on Duplicate make nine copies", made === 9, `${made} copies`);
    } finally {
      await context.close();
      server.close();
    }
  }
  const card = (x, y) => ({ op: "add", element: { type: "card", title: "Pick", x, y, w: 240, card: { type: "decision", question: "Which one?", options: [{ id: "a", label: "First" }, { id: "b", label: "Second" }] } } });
  const { server, context, page } = await openPage(browser, "light", { motion: true, seed: { Main: [card(0, 0), card(500, 0), card(0, 400), card(500, 400)] } });
  try {
    for (const [width, height] of [[280, 560], [280, 700], [320, 760]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(500);
      await page.locator(".cv-waiting").click();
      await page.waitForTimeout(600);
      const free = await page.evaluate(() => {
        const send = [...document.querySelectorAll(".cv-item .cv-primary")].map((button) => button.getBoundingClientRect()).find((r) => r.top > 0 && r.bottom < innerHeight && r.left > 0 && r.right < innerWidth);
        return send !== undefined && document.elementFromPoint(send.left + send.width / 2, send.top + send.height / 2)?.closest(".cv-primary") !== null;
      });
      check(`s. the panel leaves Send answer free after the glide at ${width}x${height}`, free);
      await page.screenshot({ path: path.join(shotDir, `pill-${width}x${height}.png`) });
      await page.keyboard.press("Escape");
    }
  } finally {
    await context.close();
    server.close();
  }
}

/** An agent moves the person's view with canvas_look. */
async function looking(browser, { motion }) {
  const { server, context, page } = await openPage(browser, "light", { seed: { Main: ASKING, Other: [{ op: "add", element: { type: "note", x: 5000, y: 5000, text: "far away" } }] }, motion });
  const at = (id) => page.locator(`.cv-item[data-id="${id}"]`).boundingBox();
  // The tools take a strip of the window, so the middle is the drawing's own.
  const centered = async (box, slack = 3) => {
    const frame = await page.locator(".cv-frame").boundingBox();
    return Math.hypot(box.x + box.width / 2 - frame.x - frame.width / 2, box.y + box.height / 2 - frame.y - frame.height / 2) < slack;
  };
  const look = (name, box) => page.evaluate((message) => window.kaganStub.push(message), { push: "look", name, box });
  const settled = async () => {
    for (let last = ""; ; ) {
      const now = JSON.stringify(await at("c2").catch(() => null)) + (await zoomLabel(page));
      if (now === last) return;
      last = now;
      await page.waitForTimeout(80);
    }
  };
  const how = motion ? "gliding" : "with reduced motion";
  try {
    await page.locator('.cv-item[data-id="v4"] x-code .shiki').waitFor();
    await page.waitForTimeout(600);
    const { x, y, w, h } = await page.evaluate(() => window.kaganStub.docs().Main.elements.find((e) => e.id === "c2"));
    await look("Main", { x, y, w, h });
    if (motion) {
      await page.waitForTimeout(120);
      check("o. the view glides to its place instead of jumping", !(await centered(await at("c2"))));
    }
    await settled();
    check(`o. an agent brings one card to the middle, at full size (${how})`, (await centered(await at("c2"))) && (await zoomLabel(page)) === "100%", `${JSON.stringify(await at("c2"))} ${await zoomLabel(page)}`);
    if (motion) {
      await look("Main", { x: x + 3000, y, w, h });
      await page.waitForTimeout(100);
      await page.mouse.move(550, 600);
      await page.mouse.wheel(0, 1);
      await frames(page);
      const stopped = await at("c2");
      await page.waitForTimeout(400);
      check("o. the person's own scroll stops the glide", JSON.stringify(await at("c2")) === JSON.stringify(stopped));
    }
    await look("Other", { x: 5000, y: 5000, w: 220, h: 120 });
    await page.waitForFunction(() => document.querySelector(".cv-name")?.textContent === "Other");
    await page.waitForTimeout(motion ? 600 : 50);
    // The question pill leaves with the first canvas, which moves the middle a little.
    const note = await page.locator('[data-id="n1"]').first().boundingBox();
    check(`o. a look at another canvas opens it there (${how})`, await centered(note, 25), JSON.stringify(note));
  } finally {
    await context.close();
    server.close();
  }
}

/** Each thread has its canvas, and the panel goes along. */
async function threads(browser) {
  const words = (text) => [{ op: "add", element: { type: "note", x: 0, y: 0, text } }];
  const { server, context, page, problems } = await openPage(browser, "light", { seed: { Main: words("main"), A: words("a"), B: words("b") } });
  const push = (message) => page.evaluate((detail) => window.kaganStub.push(detail), message);
  const goTo = (threadId) => push({ push: "context", threadId, projectId: "p1" });
  const shows = (name) => page.waitForFunction((want) => document.querySelector(".cv-name")?.textContent === want, name, { timeout: 4000 }).then(() => true, () => false);
  try {
    await page.locator("[aria-label='Main menu']").click();
    await page.getByRole("menuitem", { name: "A", exact: true }).click();
    await shows("A");
    await goTo("thr_other");
    check("p. another thread shows its own canvas, not the one picked for the last thread", await shows("Main"));
    await goTo("thr_here");
    check("p. a thread keeps the canvas the person picked for it", await shows("A"));

    // Settings and New thread report no thread on screen; half-typed words and the picked canvas stay.
    const noteBox = await page.locator('svg.cv-svg [data-id="n1"]').first().boundingBox();
    await page.mouse.dblclick(noteBox.x + noteBox.width / 2, noteBox.y + noteBox.height / 2);
    await page.waitForFunction(() => document.activeElement?.classList.contains("cv-editor"));
    await page.keyboard.press("End");
    await page.keyboard.type(" half typed");
    await page.evaluate(() => window.kaganStub.clearCalls());
    await goTo(null);
    await frames(page);
    await goTo("thr_here");
    await frames(page);
    await page.waitForTimeout(80);
    const keptEdit = await page.evaluate(() => ({
      name: document.querySelector(".cv-name")?.textContent,
      value: document.querySelector("textarea.cv-editor")?.value ?? null,
      calls: window.kaganStub.calls(),
    }));
    check(
      "p. leaving for Settings and returning to the same thread keeps the canvas and typed words",
      keptEdit.name === "A" && keptEdit.value !== null && keptEdit.value.includes("half typed") && keptEdit.calls.length === 0,
      JSON.stringify(keptEdit),
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("textarea.cv-editor") === null);
    await page.waitForFunction(() => window.kaganStub.calls().includes("apply"), null, { timeout: 4000 });
    await page.evaluate(() => window.kaganStub.clearCalls());

    await push({ push: "look", name: "B", box: { x: 0, y: 0, w: 220, h: 120 } });
    await shows("B");
    await page.evaluate(() => window.kaganStub.clearCalls());
    await goTo("thr_here");
    await frames(page);
    check("p. news about the same thread loads nothing and leaves the view", (await page.evaluate(() => window.kaganStub.calls())).length === 0 && (await shows("B")));
    await goTo("thr_other");
    await shows("Main");
    await goTo("thr_here");
    check("p. a look at another canvas is only a visit", await shows("A"));

    await push({ push: "moved", threadId: "thr_other", name: "B" });
    await frames(page);
    check("p. a canvas made for another thread does not open here", (await page.locator(".cv-name").textContent()) === "A");
    await push({ push: "moved", threadId: "thr_here", name: "B" });
    check("p. a canvas an agent makes for this thread opens", await shows("B"));
    check("p. following threads has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
  {
    const { server, context, page, problems } = await openPage(browser, "light", {
      seed: { Main: words("main"), Other: words("other") },
      pushContext: false,
      holdContext: true,
      expectName: false,
    });
    try {
      await page.waitForFunction(() => window.kaganStub.heldCount() === 1, null, { timeout: 4000 });
      await page.evaluate(() => window.kaganStub.push({ push: "look", name: "Other", box: { x: 0, y: 0, w: 220, h: 120 } }));
      await page.waitForFunction(() => document.querySelector(".cv-name")?.textContent === "Other", null, { timeout: 4000 });
      await page.evaluate(() => window.kaganStub.releaseHeld());
      await frames(page);
      await page.waitForTimeout(80);
      const name = await page.locator(".cv-name").textContent();
      check("p. a look that lands before the context answer is not overridden by the thread's canvas", name === "Other", name ?? "no name");
      check("p. the early look has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
}

/** Next and Back walk the steps an agent numbered. */
async function story(browser, theme) {
  const scene = (step, x) => ({ op: "add", element: { type: "visual", title: `Scene ${step}`, step, html: `<h2>Scene ${step}</h2>`, x, y: 0, w: 900, h: 590 } });
  // Numbered out of order, far apart, with something that is no step between them.
  const { server, context, page, problems } = await openPage(browser, theme, { seed: { Main: [scene(2, 3000), scene(1, 0), { op: "add", element: { type: "note", x: 1500, y: 0, text: "aside" } }, scene(3, 6000)], Other: [scene(1, 0)] } });
  const bar = page.locator(".cv-story");
  const next = page.locator("[aria-label='Next step']");
  const back = page.locator("[aria-label='Previous step']");
  const centered = async (id) => {
    await frames(page);
    const [box, frame] = [await page.locator(`.cv-item[data-id="${id}"]`).boundingBox(), await page.locator(".cv-frame").boundingBox()];
    return Math.hypot(box.x + box.width / 2 - frame.x - frame.width / 2, box.y + box.height / 2 - frame.y - frame.height / 2) < 3;
  };
  const says = () => page.locator(".cv-story-at").innerText();
  try {
    check(`q. a story says how long it is before it starts (${theme})`, (await says()) === "3 steps" && (await back.isDisabled()));
    await next.click();
    check("q. Next goes to the lowest number first", (await says()) === "1 of 3" && (await centered("v2")));
    await page.keyboard.press("]");
    check("q. ] goes on", (await says()) === "2 of 3" && (await centered("v1")));
    await page.screenshot({ path: path.join(shotDir, `story-${theme}.png`) });
    await next.click();
    check("q. the last step ends it", (await says()) === "3 of 3" && (await centered("v4")) && (await next.isDisabled()));
    await page.keyboard.press("[");
    check("q. [ goes back", (await says()) === "2 of 3" && (await centered("v1")));
    const [pill, tools] = [await bar.boundingBox(), await page.locator(".cv-toolbar").boundingBox()];
    check("q. the story buttons sit in the middle, over the tools", Math.abs(pill.x + pill.width / 2 - tools.x - tools.width / 2) < 1.5 && pill.y + pill.height <= tools.y);
    await page.evaluate(() => window.kaganStub.push({ push: "look", name: "Other", box: { x: 0, y: 0, w: 900, h: 590 } }));
    await page.waitForFunction(() => document.querySelector(".cv-name")?.textContent === "Other");
    await frames(page);
    check("q. one step is no story", (await bar.count()) === 0);
    check("q. the story has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

async function platformCopy(browser) {
  const { server, context, page, problems } = await openPage(browser, "light", { userAgent: LINUX_UA });
  try {
    await page.locator("[aria-label='Main menu']").click();
    const row = page.getByRole("menuitem", { name: "Copy as image" });
    const text = await row.innerText();
    check("l. on Linux the image copy is disabled and names the platforms that have it", (await row.isDisabled()) && /macOS or Windows/.test(text), text);
    check("l. the Linux menu has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

/** Loading and error states, retry, and the keyboard path through the menu and delete dialog. */
async function errors(browser) {
  {
    const { server, context, page, problems } = await openPage(browser, "light", { pushContext: false, holdOpen: true, expectName: false });
    try {
      await page.waitForFunction(() => document.querySelector(".cv-empty-title")?.textContent === "Opening canvas…", null, { timeout: 4000 });
      const loading = await page.evaluate(() => ({ title: document.querySelector(".cv-empty-title")?.textContent, role: document.querySelector(".cv-empty")?.getAttribute("role") }));
      check("r. a slow open shows a loading state before the canvas arrives", loading.title === "Opening canvas…" && loading.role === "status", JSON.stringify(loading));
      await page.evaluate(() => window.kaganStub.releaseHeld());
      await page.waitForFunction(() => (document.querySelector(".cv-name")?.textContent ?? "").length > 0, null, { timeout: 4000 });
      check("r. the loading state replaces itself and has no console errors", (await page.locator(".cv-empty-title", { hasText: "Opening canvas" }).count()) === 0 && problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
  {
    const { server, context, page, problems } = await openPage(browser, "light", { pushContext: false, failOpen: "disk full", expectName: false });
    try {
      await page.waitForFunction(() => document.querySelector(".cv-error .cv-empty-title")?.textContent === "Couldn't open this canvas", null, { timeout: 4000 });
      const text = await page.locator(".cv-error").innerText();
      check("r. a failed open shows the reason and a retry action", /disk full/.test(text) && (await page.getByRole("button", { name: "Try again" }).count()) === 1, text);
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForFunction(() => (document.querySelector(".cv-name")?.textContent ?? "").length > 0, null, { timeout: 4000 });
      check("r. retry opens the canvas and clears the error state", (await page.locator(".cv-error").count()) === 0 && (await page.locator(".cv-name").innerText()) === "Main", await page.locator(".cv-name").innerText());
      check("r. the error state has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
  {
    const { server, context, page, problems } = await openPage(browser, "light");
    try {
      const menu = page.locator("[aria-label='Main menu']");
      await menu.click();
      await page.waitForSelector("#canvas-menu");
      const first = await page.evaluate(() => ({ role: document.activeElement?.getAttribute("role"), text: document.activeElement?.textContent?.trim() }));
      await page.keyboard.press("ArrowDown");
      const second = await page.evaluate(() => document.activeElement?.textContent?.trim());
      await page.keyboard.press("ArrowUp");
      const back = await page.evaluate(() => document.activeElement?.textContent?.trim());
      await page.keyboard.press("Escape");
      const closed = await page.evaluate(() => ({ menu: document.querySelector("#canvas-menu") === null, label: document.activeElement?.getAttribute("aria-label") }));
      check("r. the menu takes focus, moves with arrow keys, and Escape returns it to the button", first.role === "menuitem" && first.text === "Main" && second === "New canvas…" && back === "Main" && closed.menu && closed.label === "Main menu", JSON.stringify({ first, second, back, closed }));

      await menu.click();
      await page.getByRole("menuitem", { name: "Delete this canvas" }).click();
      await page.getByRole("button", { name: "Keep canvas" }).click();
      await frames(page);
      const focused = await page.evaluate(() => document.activeElement?.classList.contains("cv-root"));
      check("r. closing the delete dialog returns focus to the canvas", focused);
      check("r. the keyboard menu path has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
  {
    const seed = { Main: [{ op: "add", element: { type: "box", x: 400, y: 200, w: 160, h: 100, label: "keep" } }] };
    const { server, context, page, problems } = await openPage(browser, "light", { seed });
    try {
      await page.mouse.click(200, 620);
      await page.keyboard.press("v");
      await page.keyboard.press("Meta+a");
      await page.waitForFunction(() => document.querySelectorAll("svg.cv-svg [data-handle]").length > 0 || document.querySelector(".cv-panel") !== null);
      const before = await page.evaluate(() => window.kaganStub.docs().Main);
      await page.evaluate(() => window.kaganStub.clearCalls());
      await page.locator("[aria-label='Main menu']").click();
      await page.waitForSelector("#canvas-menu");
      for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "Home", "End"]) {
        await page.keyboard.press(key);
        await frames(page);
      }
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Delete");
      await frames(page);
      await page.evaluate(() => window.kaganStub.push({ push: "context", threadId: "thr_here", projectId: "p1" }));
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.querySelector("#canvas-menu") === null);
      await frames(page);
      const after = await page.evaluate(() => ({ doc: window.kaganStub.docs().Main, calls: window.kaganStub.calls() }));
      check(
        "r. arrow keys and Backspace in the menu do not move or delete the selected drawing",
        JSON.stringify(after.doc) === JSON.stringify(before) && after.calls.length === 0,
        JSON.stringify({ calls: after.calls, box: after.doc.elements[0] }),
      );
      check("r. menu keys on a selection have no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
    } finally {
      await context.close();
      server.close();
    }
  }
}

async function mathRetry(browser) {
  for (const theme of ["light", "dark"]) {
    const seed = { Main: [{ op: "add", element: { type: "visual", x: 0, y: 0, w: 400, html: "<x-math>e^{i\\pi}</x-math>" } }] };
    const { server, context, page } = await openPage(browser, theme, { seed, failMathOnce: true });
    try {
      await page.waitForSelector(".cv-block-error", { timeout: 4000 });
      const message = await page.locator(".cv-block-error").innerText();
      check(`m. a failed maths stylesheet says why (${theme})`, /KaTeX styles did not load/.test(message), message);
      fs.mkdirSync(shotDir, { recursive: true });
      await page.screenshot({ path: path.join(shotDir, `math-error-${theme}.png`) });
      await page.evaluate(() => window.kaganStub.agentEdit("Main", [{ op: "update", id: "v1", patch: { html: "<x-math>e^{i\\pi}</x-math> " } }]));
      await page.locator('.cv-item[data-id="v1"] x-math .katex').waitFor({ timeout: 4000 });
      check(`m. a failed maths stylesheet loads on the next draw (${theme})`, (await page.locator(".cv-block-error").count()) === 0 && (await page.locator("#katex-css").count()) === 1);
    } finally {
      await context.close();
      server.close();
    }
  }
}

/** Shortcuts, clipboard and focus when the menu is open. */
async function menuFocus(browser) {
  const seed = { Main: [{ op: "add", element: { type: "box", x: 400, y: 200, w: 160, h: 100, label: "keep" } }] };
  const { server, context, page, problems } = await openPage(browser, "light", { seed });
  try {
    await page.mouse.click(200, 620);
    await frames(page);
    const at = await page.evaluate(() => {
      const r = document.querySelector("svg.cv-svg [data-id='b1']").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.keyboard.press("v");
    await page.mouse.click(at.x, at.y);
    await frames(page);
    const selected = await page.evaluate(() => document.querySelector('svg.cv-svg g[pointer-events="none"] > rect[stroke="var(--accent)"]') !== null);
    check("s. the box is selected before the menu opens", selected);
    const before = await page.evaluate(() => window.kaganStub.docs().Main);
    await page.evaluate(() => window.kaganStub.clearCalls());
    await page.locator("[aria-label='Main menu']").click();
    await page.waitForSelector("#canvas-menu");
    await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem");
    await page.keyboard.press("Meta+x");
    await page.keyboard.press("Meta+c");
    await page.keyboard.press("Meta+v");
    // Also exercise paste with words on the clipboard event even when the system clipboard is empty.
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData("text/plain", "pasted words");
      document.activeElement?.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await frames(page);
    await frames(page);
    const clipboard = await page.evaluate(() => ({ doc: window.kaganStub.docs().Main, calls: window.kaganStub.calls(), menu: document.querySelector("#canvas-menu") !== null }));
    check(
      "s. cut, copy and paste in the open menu leave the drawing alone",
      JSON.stringify(clipboard.doc) === JSON.stringify(before) && !clipboard.calls.includes("apply") && clipboard.menu,
      JSON.stringify({ calls: clipboard.calls, elements: clipboard.doc.elements.map((e) => e.id) }),
    );
    for (let i = 0; i < 20; i++) {
      await page.keyboard.press("Tab");
      await frames(page);
      if (await page.evaluate(() => document.querySelector("#canvas-menu") === null)) break;
    }
    const closed = await page.evaluate(() => ({
      menu: document.querySelector("#canvas-menu") === null,
      inMenu: document.activeElement?.closest("#canvas-menu") !== null,
    }));
    await page.keyboard.press("r");
    await frames(page);
    const tools = await pressed(page);
    check(
      "s. tabbing out of the menu closes it, and a shortcut works again",
      closed.menu && !closed.inMenu && tools.includes("Rectangle"),
      JSON.stringify({ closed, tools }),
    );
    // WebKit on a Mac gives a pressed button no focus, so each row must still take its click.
    const row = async (name) => {
      await page.locator("[aria-label='Main menu']").click();
      await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem");
      await page.getByRole("menuitem", { name }).click({ timeout: 2000 }).catch(() => undefined);
      await frames(page);
    };
    await row(/^New canvas/);
    const naming = await page.evaluate(() => document.activeElement?.tagName === "INPUT" && document.activeElement.closest("#canvas-menu") !== null);
    check("s. a click on New canvas opens its field and focuses it", naming);
    await page.keyboard.type("second");
    await page.keyboard.press("Enter");
    const made = await page.waitForFunction(() => document.querySelector(".cv-name")?.textContent === "second", null, { timeout: 2000 }).then(() => true, () => false);
    await row(/^Main$/);
    const back = await page.waitForFunction(() => document.querySelector(".cv-name")?.textContent === "Main", null, { timeout: 2000 }).then(() => true, () => false);
    check("s. a click on a canvas in the menu opens it", made && back, JSON.stringify({ made, back }));
    await page.locator("[aria-label='Zoom in']").click();
    const zoomed = await page.locator(".cv-zoom").innerText();
    await row(/^Zoom to fit/);
    await page.waitForFunction((was) => document.querySelector(".cv-zoom")?.textContent !== was, zoomed, { timeout: 2000 }).catch(() => undefined);
    check("s. a click on Zoom to fit fits the drawing", (await page.locator(".cv-zoom").innerText()) !== zoomed, zoomed);
    await row(/^Delete this canvas/);
    check("s. a click on Delete asks first", await page.locator("[role=alertdialog]").isVisible());
    await page.keyboard.press("Escape");
    check("s. menu focus and clipboard keys have no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

/** A thread switch while a gesture is still down ends it without an effect. */
async function gestures(browser) {
  const box = (label) => [{ op: "add", element: { type: "box", x: 300, y: 200, w: 160, h: 100, label } }];
  const { server, context, page, problems } = await openPage(browser, "light", { seed: { Main: box("main"), Other: box("other") } });
  const goTo = (threadId) => page.evaluate((detail) => window.kaganStub.push(detail), { push: "context", threadId, projectId: "p1" });
  const shows = (name) => page.waitForFunction((want) => document.querySelector(".cv-name")?.textContent === want, name, { timeout: 4000 }).then(() => true, () => false);
  const center = () =>
    page.evaluate(() => {
      const r = document.querySelector("svg.cv-svg [data-id='b1']").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
  try {
    // Give the other thread its own canvas.
    await goTo("thr_other");
    await shows("Main");
    await page.locator("[aria-label='Main menu']").click();
    await page.getByRole("menuitem", { name: "Other", exact: true }).click();
    await shows("Other");
    await goTo("thr_here");
    await shows("Main");
    await page.evaluate(() => window.kaganStub.clearCalls());

    await page.keyboard.press("e");
    let at = await center();
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await frames(page);
    await goTo("thr_other");
    const erasedOn = await shows("Other");
    await frames(page);
    await page.mouse.up();
    await page.waitForTimeout(60);
    const erase = await page.evaluate(() => ({ docs: window.kaganStub.docs(), calls: window.kaganStub.calls() }));
    check(
      "s. an erase drag across a canvas switch does not erase on the next canvas",
      erasedOn && erase.docs.Other.elements.some((e) => e.id === "b1") && erase.docs.Main.elements.some((e) => e.id === "b1") && !erase.calls.includes("apply"),
      JSON.stringify({ calls: erase.calls, other: erase.docs.Other.elements, main: erase.docs.Main.elements }),
    );

    await goTo("thr_here");
    await shows("Main");
    await page.evaluate(() => window.kaganStub.clearCalls());
    await page.keyboard.press("v");
    at = await center();
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + 30, at.y + 20, { steps: 4 });
    await frames(page);
    await goTo("thr_other");
    const movedOn = await shows("Other");
    await frames(page);
    await page.mouse.up();
    await page.waitForTimeout(60);
    const move = await page.evaluate(() => ({ docs: window.kaganStub.docs(), calls: window.kaganStub.calls() }));
    const other = move.docs.Other.elements.find((e) => e.id === "b1");
    check(
      "s. a move drag across a canvas switch does not move the next canvas",
      movedOn && other?.x === 300 && other?.y === 200 && !move.calls.includes("apply"),
      JSON.stringify({ calls: move.calls, other }),
    );
    // The next canvas is still on its way: what starts now belongs to the canvas on screen.
    await goTo("thr_here");
    await shows("Main");
    await page.evaluate(() => {
      window.kaganStub.clearCalls();
      window.kaganStub.holdNext("open");
    });
    await goTo("thr_other");
    await page.waitForFunction(() => window.kaganStub.heldCount() === 1, null, { timeout: 4000 });
    await page.keyboard.press("e");
    at = await center();
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await frames(page);
    await page.evaluate(() => window.kaganStub.releaseHeld());
    const lateOn = await shows("Other");
    await frames(page);
    await page.mouse.up();
    await page.waitForTimeout(60);
    const late = await page.evaluate(() => ({ docs: window.kaganStub.docs(), calls: window.kaganStub.calls() }));
    check(
      "s. an erase that starts while the next canvas loads does not erase on it",
      lateOn && late.docs.Other.elements.some((e) => e.id === "b1") && !late.calls.includes("apply"),
      JSON.stringify({ calls: late.calls, other: late.docs.Other.elements }),
    );
    check("s. switching in the middle of a gesture has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

/** Half-typed words save to the canvas they were typed on before the page shows another. */
async function typingSwitch(browser) {
  const words = (text) => [{ op: "add", element: { type: "note", x: 300, y: 200, text } }];
  const { server, context, page, problems } = await openPage(browser, "light", { seed: { Main: words("main"), Other: words("other") } });
  const goTo = (threadId) => page.evaluate((detail) => window.kaganStub.push(detail), { push: "context", threadId, projectId: "p1" });
  const shows = (name) => page.waitForFunction((want) => document.querySelector(".cv-name")?.textContent === want, name, { timeout: 4000 }).then(() => true, () => false);
  const noteAt = () =>
    page.evaluate(() => {
      const r = document.querySelector("svg.cv-svg [data-id='n1']").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
  const start = async (at) => {
    await page.mouse.dblclick(at.x, at.y);
    await page.waitForFunction(() => document.activeElement?.classList.contains("cv-editor"));
    // End does not move the caret in WebKit on a Mac.
    await page.evaluate(() => document.activeElement.setSelectionRange(1e6, 1e6));
  };
  try {
    await goTo("thr_other");
    await shows("Main");
    await page.locator("[aria-label='Main menu']").click();
    await page.getByRole("menuitem", { name: "Other", exact: true }).click();
    await shows("Other");
    await goTo("thr_here");
    await shows("Main");
    await page.evaluate(() => window.kaganStub.clearCalls());

    await start(await noteAt());
    await page.keyboard.type(" half typed");
    await goTo("thr_other");
    const switched = await shows("Other");
    await page.waitForFunction(() => window.kaganStub.docs().Main.elements.find((e) => e.id === "n1")?.text === "main half typed", null, { timeout: 2000 }).catch(() => undefined);
    await frames(page);
    const saved = await page.evaluate(() => window.kaganStub.docs());
    check(
      "s. half-typed words save to the canvas they were typed on before a thread switch",
      switched && saved.Main.elements.find((e) => e.id === "n1")?.text === "main half typed" && saved.Other.elements.find((e) => e.id === "n1")?.text === "other",
      JSON.stringify({ main: saved.Main.elements, other: saved.Other.elements }),
    );

    await goTo("thr_here");
    await shows("Main");
    await start(await noteAt());
    await page.keyboard.type(" more");
    await page.evaluate(() => window.kaganStub.failNext("apply", "disk full"));
    await goTo("thr_other");
    const failedOn = await shows("Other");
    await page.waitForFunction(() => document.querySelector(".cv-toast-error")?.textContent?.includes("disk full"), null, { timeout: 2000 }).catch(() => undefined);
    await page.waitForTimeout(80);
    await frames(page);
    const failed = await page.evaluate(() => ({
      name: document.querySelector(".cv-name")?.textContent ?? "",
      toast: document.querySelector(".cv-toast-error")?.textContent ?? "",
      docs: window.kaganStub.docs(),
      calls: window.kaganStub.calls(),
    }));
    check(
      "s. a failed save while switching shows the error and keeps the next canvas",
      failedOn && failed.name === "Other" && /disk full/.test(failed.toast) && failed.docs.Main.elements.find((e) => e.id === "n1")?.text === "main half typed" && failed.docs.Other.elements.find((e) => e.id === "n1")?.text === "other",
      JSON.stringify({ name: failed.name, toast: failed.toast, calls: failed.calls }),
    );

    await goTo("thr_here");
    await shows("Main");
    await page.locator("[aria-label='Sticky note']").click();
    await page.mouse.click(700, 460);
    await page.waitForFunction(() => document.activeElement?.classList.contains("cv-editor"));
    await page.keyboard.type("draft note");
    await goTo("thr_other");
    await shows("Other");
    await page.waitForFunction(() => window.kaganStub.docs().Main.elements.some((e) => e.type === "note" && e.text === "draft note"), null, { timeout: 2000 }).catch(() => undefined);
    await frames(page);
    const draft = await page.evaluate(() => window.kaganStub.docs());
    check(
      "s. a new sticky note being typed saves to the old canvas before a thread switch",
      draft.Main.elements.filter((e) => e.type === "note" && e.text === "draft note").length === 1 && draft.Other.elements.every((e) => e.text !== "draft note"),
      JSON.stringify({ main: draft.Main.elements, other: draft.Other.elements }),
    );
    check("s. switching while typing has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

/** A failed context call does not undo a canvas an early look already opened. */
async function earlyLookFail(browser) {
  const words = (text) => [{ op: "add", element: { type: "note", x: 0, y: 0, text } }];
  const { server, context, page, problems } = await openPage(browser, "light", {
    seed: { Main: words("main"), Other: words("other") },
    pushContext: false,
    holdContext: true,
    expectName: false,
  });
  try {
    await page.waitForFunction(() => window.kaganStub.heldCount() === 1, null, { timeout: 4000 });
    await page.evaluate(() => window.kaganStub.push({ push: "look", name: "Other", box: { x: 0, y: 0, w: 220, h: 120 } }));
    await page.waitForFunction(() => document.querySelector(".cv-name")?.textContent === "Other", null, { timeout: 4000 });
    await page.evaluate(() => window.kaganStub.failNext("context", "context failed"));
    await page.evaluate(() => window.kaganStub.releaseHeld());
    await page.waitForFunction(() => document.querySelector(".cv-toast-error")?.textContent?.includes("context failed"), null, { timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(80);
    await frames(page);
    const name = await page.locator(".cv-name").textContent();
    check("p. a context failure after an early look keeps the look's canvas", name === "Other", name ?? "no name");
    check("p. a context failure after an early look has no console errors", problems.length === 0, problems.join(" | ").slice(0, 300));
  } finally {
    await context.close();
    server.close();
  }
}

const SECTIONS = {
  functional,
  panel,
  reconciliation,
  sizing,
  mathRetry,
  async drawing(browser) {
    await narrowDraw(browser);
    await narrowDraw(browser, { coarse: true });
    await savedDrag(browser, 600);
    await savedDrag(browser, 1100);
    await undoDraw(browser);
  },
  bridge,
  errors,
  platformCopy,
  threads,
  earlyLookFail,
  menuFocus,
  stylePanel,
  gestures,
  typingSwitch,
  ...Object.fromEntries(
    Object.entries({ items, asking, story, screenshots, states }).map(([name, section]) => [
      name,
      async (browser) => {
        await section(browser, "light");
        await section(browser, "dark");
      },
    ]),
  ),
  async looking(browser) {
    await looking(browser, { motion: true });
    await looking(browser, { motion: false });
  },
};
const chosen = process.argv.slice(2);
const unknown = chosen.filter((name) => !(name in SECTIONS));
if (unknown.length > 0) throw new Error(`No section ${unknown.join(", ")}. Sections: ${Object.keys(SECTIONS).join(", ")}`);

const browser = await engine.launch();
try {
  for (const [name, section] of Object.entries(SECTIONS)) if (chosen.length === 0 || chosen.includes(name)) await section(browser);
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length === 0 ? 0 : 1);
