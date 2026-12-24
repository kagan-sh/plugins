import { errorMessage } from "../errors.ts";
import { isItem } from "../blocks.ts";
import { isAnswered } from "../cards.ts";
import { saveAnswer, applyValidatedOps, fitHeights, type Doc } from "../model.ts";
import { readOps } from "../notation.ts";
import { itemUnder } from "../attach.ts";
import { contentBounds } from "../diagram.ts";
import type { Heard, Look, PageRequest } from "../protocol.ts";
import { imagePart } from "./images.ts";
import { answered, noted, pressed } from "./messages.ts";
import { inStretches, OutOfTime } from "./pace.ts";
import type { Store } from "./store.ts";
import { changes, dump, normalizeName, summary } from "../text.ts";
import { picture } from "../picture.ts";
import { layoutSteps } from "../route.ts";
import type { PngUploads } from "./upload.ts";

/** What the page and the agents need from kagan. The app wires the real host; tests pass fakes. */
export type Deps = {
  store: Store;
  png: PngUploads;
  /** Tells the panel the canvas changed. */
  announce(doc: Doc): Promise<void>;
  /** What a thread shows has changed. With a thread, the panel beside it goes to that canvas. */
  moved(threadId: string | undefined, name: string): Promise<void>;
  /** Moves the person's view. False when the asking thread is not on screen, so nothing moved. */
  look(look: Look, threadId: string | undefined): Promise<boolean>;
  /** The look that waited for the page to load, once. */
  waitingLook(): Look | null;
  /** Gives an agent the person's note, answer or press. Never presses Enter in a plain shell. */
  tell(threadId: string, text: string): Promise<Heard>;
  /** Reads a file of the plugin's data folder. */
  readFile(path: string): Promise<Uint8Array>;
  /** The full path of the picture folder, made when missing. */
  imageFolder(): Promise<string>;
  /** The canvas a new thread opens on. */
  defaultName(threadId: string | undefined): Promise<string>;
  /** Puts a base64 PNG on the clipboard. */
  writePng(base64: string): void;
};

/** The canvas the panel shows beside a thread: its own, or its project's. */
export async function threadCanvas({ store, defaultName }: Pick<Deps, "store" | "defaultName">, threadId: string | undefined): Promise<string> {
  const own = threadId === undefined ? undefined : await store.canvasOf(threadId);
  return normalizeName(own ?? (await defaultName(threadId)));
}

/** Every canvas on its own line, with a mark on the one beside this thread. */
async function listed(deps: Deps, threadId: string | undefined): Promise<string> {
  const names = await deps.store.listNames();
  if (names.length === 0) return "No canvases yet.";
  const mine = threadId === undefined ? undefined : await threadCanvas(deps, threadId);
  return names.map((name) => (name === mine ? `${name} (beside this thread)` : name)).join("\n");
}

/** A saved edit still answers well before kagan ends a tool call at 120 s. */
const LAYOUT_LIMIT_MS = 60_000;

/** An agent's edit. A canvas it creates becomes its thread's own, unless the person chose one for that thread. */
async function editCanvas(deps: Deps, input: Record<string, unknown>, threadId: string | undefined): Promise<string> {
  if (typeof input.name !== "string" || input.name.trim() === "") throw new Error("canvas_edit needs a name");
  const ops = readOps(input.ops);
  const name = normalizeName(input.name);
  const result = await deps.store.change(name, (doc) => applyValidatedOps(doc, ops, threadId), input.create === true);
  const added = result.added.length === 0 ? "" : `. Added: ${result.added.join(" ")}`;
  await deps.announce(result.doc);
  if (result.created && threadId !== undefined) {
    let kept = false;
    try {
      if ((await deps.store.canvasOf(threadId)) === undefined) {
        await deps.store.keep(threadId, name);
        kept = true;
      }
    } catch (cause) {
      // The edit is already saved; a failed link must not report it as unsaved.
      return `Saved "${result.doc.name}", but it could not be kept with this thread: ${errorMessage(cause)}${added}`;
    }
    if (kept) await deps.moved(threadId, name);
  }
  try {
    const deadline = Date.now() + LAYOUT_LIMIT_MS;
    for (const { elements } of [result.before, result.doc]) await inStretches(layoutSteps(elements), deadline);
    return changes(result.before, result.doc, result.added);
  } catch (cause) {
    // The edit is already saved; a layout failure or slow check must not report it as unsaved.
    if (cause instanceof OutOfTime) return `Saved "${result.doc.name}", but the layout check was skipped: the drawing took too long${added}`;
    return `Saved "${result.doc.name}", but the layout failed: ${errorMessage(cause)}${added}`;
  }
}

/** Shows the person some elements, or the whole canvas when none are named. */
async function look(deps: Deps, canvas: string, ids: string[], threadId?: string): Promise<string> {
  const doc = await deps.store.read(normalizeName(canvas));
  const missing = ids.find((id) => !doc.elements.some((element) => element.id === id));
  if (missing !== undefined) throw new Error(`no element ${missing}`);
  await inStretches(layoutSteps(doc.elements));
  const box = contentBounds(doc, ids.length === 0 ? doc.elements : doc.elements.filter((element) => ids.includes(element.id)));
  if (box === null) throw new Error("the canvas is empty");
  const what = ids.length === 0 ? "the whole canvas" : ids.join(" ");
  if (!(await deps.look({ name: doc.name, box }, threadId))) return "The view did not move: this thread is not on screen.";
  return `The view shows ${what}.`;
}

/** An agent tool call. Throws a sentence per failure; the caller marks it as an error. */
export async function runTool(deps: Deps, name: string, input: Record<string, unknown>, threadId?: string): Promise<string> {
  const { store } = deps;
  if (name === "canvas_read") {
    if (typeof input.name !== "string") return listed(deps, threadId);
    const doc = await store.read(normalizeName(input.name));
    if (typeof input.id !== "string") {
      await inStretches(layoutSteps(doc.elements));
      return dump(doc);
    }
    const element = doc.elements.find((candidate) => candidate.id === input.id);
    if (element === undefined) throw new Error(`no element ${input.id}`);
    return JSON.stringify(element);
  }
  if (name === "canvas_edit") return editCanvas(deps, input, threadId);
  if (name === "canvas_look") {
    if (typeof input.name !== "string") throw new Error("canvas_look needs a name");
    return look(deps, input.name, Array.isArray(input.ids) ? input.ids.map(String) : [], threadId);
  }
  throw new Error(`Unknown tool ${name}`);
}

/** Prints a canvas as an agent sees it: a text picture, then a line per element. */
async function show(deps: Deps, [canvas, ...ids]: string[], threadId: string | undefined): Promise<string> {
  const doc = await deps.store.read(canvas === undefined ? await threadCanvas(deps, threadId) : normalizeName(canvas));
  const missing = ids.find((id) => !doc.elements.some((element) => element.id === id));
  if (missing !== undefined) throw new Error(`no element ${missing}`);
  const drawn = await inStretches(picture(doc, ids));
  return `${summary(doc)}\n\n${drawn}`;
}

/** One `kg canvas` command. */
export async function runCli(
  deps: Deps,
  command: string,
  argv: string[],
  threadId?: string,
): Promise<{ exitCode: number; stdout?: string; stderr?: string }> {
  const usage = "Usage: kg canvas list\n       kg canvas show [name] [id...]\n       kg canvas look <name> [id...]\n       kg canvas images";
  try {
    if (command === "list" && argv.length === 0) return { exitCode: 0, stdout: await listed(deps, threadId) };
    if (command === "show" && (argv.length > 0 || threadId !== undefined)) return { exitCode: 0, stdout: await show(deps, argv, threadId) };
    if (command === "look" && argv[0] !== undefined) return { exitCode: 0, stdout: await look(deps, argv[0], argv.slice(1), threadId) };
    if (command === "images" && argv.length === 0) return { exitCode: 0, stdout: await deps.imageFolder() };
    return { exitCode: 1, stderr: usage };
  } catch (error) {
    return { exitCode: 1, stderr: errorMessage(error) };
  }
}

/** One message from the page. Throws a sentence per failure; the page hears it as a reply. */
export async function runPage(deps: Deps, request: PageRequest, context: { threadId?: string; projectId?: string }): Promise<unknown> {
  const { store } = deps;
  /** The agent that drew it hears it, or the thread on screen when a person pasted it. */
  const hear = async (author: string | undefined, text: string): Promise<Heard> => {
    const threadId = author ?? context.threadId;
    return threadId === undefined ? "missed" : deps.tell(threadId, text);
  };
  switch (request.call) {
    case "open": {
      const { threadId } = request;
      const name = request.name === undefined ? await threadCanvas(deps, threadId ?? context.threadId) : normalizeName(request.name);
      const doc = await store.open(name);
      // A name and a thread together: the person chose this canvas for that thread.
      if (request.name !== undefined && threadId !== undefined) {
        await store.keep(threadId, name);
        await deps.moved(undefined, name);
      }
      return { name, doc };
    }
    case "list":
      return { names: await store.listNames() };
    case "context":
      return { threadId: context.threadId ?? null, projectId: context.projectId ?? null, look: deps.waitingLook() };
    case "apply": {
      const result = await store.change(normalizeName(request.name), (doc) => applyValidatedOps(doc, request.ops));
      await deps.announce(result.doc);
      return { doc: result.doc, added: result.added };
    }
    case "undo":
    case "redo": {
      const doc = await store.step(normalizeName(request.name), request.call);
      await deps.announce(doc);
      return { doc };
    }
    case "delete": {
      const name = normalizeName(request.name);
      const names = await store.remove(name);
      await deps.moved(undefined, name);
      return { names };
    }
    case "note": {
      const doc = await store.read(normalizeName(request.name));
      const note = doc.elements.find((e) => e.id === request.element);
      if (note?.type !== "note") throw new Error(`${request.element} is not a note`);
      // A note talks to the thread beside the canvas, whoever drew what it sits on.
      return { heard: await hear(undefined, noted(doc.name, note, itemUnder(note, doc.elements))) };
    }
    case "pngChunk": {
      // Copy as image: the page sends the PNG in ordered pieces, and the last one puts it on the clipboard.
      const base64 = deps.png.accept(request.upload, request.index, request.last, request.data);
      if (base64 !== null) deps.writePng(base64);
      return {};
    }
    case "measure": {
      const doc = await store.settle(normalizeName(request.name), (current) => fitHeights(current, request.sizes));
      await deps.announce(doc);
      return { doc };
    }
    case "answer": {
      const { pick, text, results } = request;
      // Saved first: an agent that cannot hear it now still reads it on the canvas.
      const { doc } = await store.change(normalizeName(request.name), (current) => ({ doc: saveAnswer(current, request.element, { pick, text, results }) }));
      await deps.announce(doc);
      const element = doc.elements.find((e) => e.id === request.element);
      if (element?.type !== "card" || !isAnswered(element.card)) throw new Error("The answer was not saved");
      const words = answered(doc.name, element.id, element.card);
      return { doc, heard: await hear(element.by, words) };
    }
    case "press": {
      const doc = await store.read(normalizeName(request.name));
      const item = doc.elements.find((e) => e.id === request.element);
      if (item === undefined || !isItem(item)) throw new Error(`${request.element} has no buttons`);
      return { heard: await hear(item.by, pressed(doc.name, item, request)) };
    }
    case "image":
      return imagePart(deps.readFile, request.file, request.part);
  }
}
