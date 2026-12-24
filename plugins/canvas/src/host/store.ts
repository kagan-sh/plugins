import { emptyDoc, type Doc } from "../model.ts";
import { docOf, elementsOf, type CanvasRows, type StepChange } from "./rows.ts";
import { normalizeName } from "../text.ts";

/** Undo steps kept per canvas. */
export const UNDO_DEPTH = 25;

/** The largest canvas the page can take: one page message holds 1 MiB, and the envelope needs a little of it. */
export const DOC_MAX_BYTES = 1_000_000;

const bytes = (text: string) => new TextEncoder().encode(text).length;

export type Store = ReturnType<typeof createStore>;

/** The canvas store over the plugin's own database file. */
export function createStore(rows: CanvasRows) {
  let migrated: Promise<unknown> | null = null;
  let chain: Promise<unknown> = Promise.resolve();

  /** Runs one store call after the one before it, so two edits never interleave. */
  function serial<T>(run: () => Promise<T>): Promise<T> {
    const next = chain.then(run);
    chain = next.catch(() => undefined);
    return next;
  }

  function ready(): Promise<unknown> {
    // A failed migration is not cached: the next call retries instead of failing forever.
    migrated ??= rows.migrate().catch((error: unknown) => {
      migrated = null;
      throw error;
    });
    return migrated;
  }

  const save = (doc: Doc, steps?: StepChange) => rows.save(doc.name, JSON.stringify(doc), Date.now(), steps);

  async function requireText(name: string, hint = ""): Promise<string> {
    const text = await rows.get(name);
    if (text !== undefined) return text;
    const known = await rows.names();
    throw new Error(
      `No canvas named "${name}". ${known.length === 0 ? "There are no canvases yet." : `Known canvases: ${known.join(", ")}.`}${hint}`,
    );
  }

  function listNames(): Promise<string[]> {
    return serial(async () => {
      await ready();
      return rows.names();
    });
  }

  /** Reads a canvas, creating it empty the first time the panel asks for it. */
  function open(name: string): Promise<Doc> {
    return serial(async () => {
      await ready();
      const text = await rows.get(name);
      if (text !== undefined) return docOf(text, name);
      const doc = emptyDoc(name);
      await save(doc);
      return doc;
    });
  }

  /**
   * Saves what `edit` makes of the canvas, as one undo step. Agents and the panel both write through
   * here. With `create`, a missing canvas starts empty, and a failed edit leaves none behind.
   */
  function change<T extends { doc: Doc }>(name: string, edit: (doc: Doc) => T, create = false): Promise<T & { before: Doc; created: boolean }> {
    return serial(async () => {
      await ready();
      const found = await rows.get(name);
      const created = create && found === undefined;
      const was = created ? JSON.stringify(emptyDoc(name)) : (found ?? (await requireText(name, ' To make it, add "create": true.')));
      const before = docOf(was, name);
      const result = edit(before);
      const text = JSON.stringify(result.doc);
      const size = bytes(text);
      if (size > DOC_MAX_BYTES && size > bytes(was))
        throw new Error(`Canvas "${name}" is full: it holds at most ${DOC_MAX_BYTES / 1000} kB. Delete something, or start another canvas.`);
      await rows.save(name, text, Date.now(), { push: JSON.stringify(before.elements), depth: UNDO_DEPTH });
      return { ...result, before, created };
    });
  }

  /** Saves a change nobody made, such as measured heights. It adds no undo step. */
  function settle(name: string, edit: (doc: Doc) => Doc): Promise<Doc> {
    return serial(async () => {
      await ready();
      const before = docOf(await requireText(name), name);
      const doc = edit(before);
      if (doc !== before) await rows.saveDoc(name, JSON.stringify(doc));
      return doc;
    });
  }

  /** Moves one step through the undo stacks. Ids never go back, so a redo cannot clash. */
  function step(name: string, direction: "undo" | "redo"): Promise<Doc> {
    return serial(async () => {
      await ready();
      const current = docOf(await requireText(name), name);
      const [from, to] = direction === "undo" ? (["history", "future"] as const) : (["future", "history"] as const);
      const take = await rows.last(name, from);
      const elements = take && elementsOf(take);
      if (take === undefined || elements === undefined) throw new Error(`Nothing to ${direction} on "${current.name}"`);
      const doc: Doc = { ...current, rev: current.rev + 1, elements };
      await save(doc, { take, push: JSON.stringify(current.elements), to });
      return doc;
    });
  }

  function remove(name: string): Promise<string[]> {
    return serial(async () => {
      await ready();
      // A row written before names were normalized still carries its raw spelling, so delete both.
      await rows.remove([...new Set([name, normalizeName(name)])]);
      return rows.names();
    });
  }

  /** Reads a canvas that must already exist. Used by the agent tools and the CLI. */
  function read(name: string): Promise<Doc> {
    return serial(async () => {
      await ready();
      return docOf(await requireText(name), name);
    });
  }

  /** Reads a canvas when it exists, without making one or throwing. */
  function find(name: string): Promise<Doc | undefined> {
    return serial(async () => {
      await ready();
      const text = await rows.get(name);
      return text === undefined ? undefined : docOf(text, name);
    });
  }

  /** The canvas a thread keeps, when it has one of its own. */
  function canvasOf(threadId: string): Promise<string | undefined> {
    return serial(async () => {
      await ready();
      return rows.canvasOf(threadId);
    });
  }

  function keep(threadId: string, name: string): Promise<void> {
    return serial(async () => {
      await ready();
      await rows.keep(threadId, name);
    });
  }

  return { listNames, open, change, settle, step, remove, read, find, canvasOf, keep };
}
