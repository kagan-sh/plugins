// A stand-in for kagan's plugin side, for tests outside kagan. It answers the protocol in
// src/protocol.ts from an in-memory store, with the real drawing model (src/model.ts).
// It proves the page, not the kagan window.
import { saveAnswer, applyOps, emptyDoc, fitHeights, type Doc, type Op } from "../../src/model.ts";

type Request = { id: number; call: string; [key: string]: any };

const docs = new Map<string, Doc>();
// A page can start with saved drawings: window.__seed maps a canvas name to the ops that draw it.
const seeded = (globalThis as { __seed?: Record<string, Op[]> }).__seed ?? {};
for (const [name, ops] of Object.entries(seeded)) docs.set(name, applyOps(emptyDoc(name), ops).doc);
const undo = new Map<string, Doc[]>();
const redo = new Map<string, Doc[]>();
const pngParts: { index: number; last: boolean; data: string }[] = [];
const noted: string[] = [];
const opened: (string | undefined)[] = [];
const presses: Request[] = [];
/** The canvas each thread keeps, as the plugin saves it. */
const kept = new Map<string, string>();
const corrupt = new Set<string>();
const holds = new Map<string, number>();
const failures = new Map<string, string>();
const held: Request[] = [];
const calls: string[] = [];

function docFor(name: string): Doc {
  let doc = docs.get(name);
  if (doc === undefined) {
    doc = emptyDoc(name);
    docs.set(name, doc);
  }
  return doc;
}

function dispatch(detail: unknown) {
  window.dispatchEvent(new CustomEvent("kagan", { detail }));
}
const ok = (id: number, value: unknown) => dispatch({ reply: id, ok: true, value });
const fail = (id: number, error: string) => dispatch({ reply: id, ok: false, error });

function write(name: string, next: Doc) {
  docs.set(name, next);
}

function handle(request: Request) {
  const { id } = request;
  calls.push(request.call);
  try {
    // A corrupted answer for a call the test asked to break: a value that does not fit the protocol.
    if (corrupt.delete(request.call)) return ok(id, { names: "oops" });
    // A held call lets the test decide when its answer arrives, so it can arrive after a newer one.
    const holding = holds.get(request.call) ?? 0;
    if (holding > 0) {
      holds.set(request.call, holding - 1);
      held.push(request);
      return;
    }
    const failed = failures.get(request.call);
    if (failed !== undefined) {
      failures.delete(request.call);
      return fail(id, failed);
    }
    switch (request.call) {
      case "open": {
        opened.push(request.threadId);
        if (request.name !== undefined && request.threadId !== undefined) kept.set(request.threadId, request.name);
        const name: string = request.name ?? kept.get(request.threadId) ?? "Main";
        ok(id, { name, doc: docFor(name) });
        return;
      }
      case "list":
        docFor("Main");
        ok(id, { names: [...docs.keys()] });
        return;
      case "apply": {
        const name: string = request.name;
        const current = docFor(name);
        const result = applyOps(current, request.ops as Op[]);
        undo.set(name, [...(undo.get(name) ?? []), current]);
        redo.set(name, []);
        write(name, result.doc);
        // Announce the change before the call answers, as main.ts does.
        dispatch({ push: "changed", name, rev: result.doc.rev });
        ok(id, { doc: result.doc, added: result.added });
        return;
      }
      case "undo":
      case "redo": {
        const name: string = request.name;
        const from = request.call === "undo" ? undo : redo;
        const to = request.call === "undo" ? redo : undo;
        const stack = from.get(name) ?? [];
        const previous = stack.pop();
        if (previous === undefined) return fail(id, "Nothing to undo.");
        const current = docFor(name);
        from.set(name, stack);
        to.set(name, [...(to.get(name) ?? []), current]);
        // Undo and redo bump the revision as the store does, and main.ts announces the change before the call answers.
        const next = { ...previous, rev: current.rev + 1 };
        write(name, next);
        dispatch({ push: "changed", name, rev: next.rev });
        ok(id, { doc: next });
        return;
      }
      case "delete": {
        docs.delete(request.name);
        docFor("Main");
        ok(id, { names: [...docs.keys()] });
        return;
      }
      case "context":
        ok(id, { threadId: "thr_here", projectId: "p1", look: null });
        return;
      case "note": {
        const note = docFor(request.name).elements.find((e) => e.id === request.element);
        if (note?.type === "note") noted.push(note.text);
        ok(id, { heard: "sent" });
        return;
      }
      case "measure": {
        const current = docFor(request.name);
        const next = fitHeights(current, request.sizes);
        write(request.name, next);
        if (next !== current) dispatch({ push: "changed", name: request.name, rev: next.rev });
        ok(id, { doc: next });
        return;
      }
      case "answer": {
        const next = saveAnswer(docFor(request.name), request.element, { pick: request.pick, text: request.text, results: request.results });
        write(request.name, next);
        ok(id, { doc: next, heard: "sent" });
        return;
      }
      case "press":
        presses.push(request);
        ok(id, { heard: "sent" });
        return;
      case "image":
        ok(id, { type: "image/png", parts: 1, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" });
        return;
      case "pngChunk":
        pngParts.push({ index: request.index, last: request.last, data: request.data });
        ok(id, {});
        return;
      default:
        fail(id, `Unknown call ${request.call}`);
    }
  } catch (cause) {
    fail(id, cause instanceof Error ? cause.message : String(cause));
  }
}

Object.assign(window, {
  kagan: {
    post(message: unknown) {
      const request = message as Request;
      setTimeout(() => handle(request), 0);
      return true;
    },
  },
  kaganStub: {
    corruptNext(call: string) {
      corrupt.add(call);
    },
    holdNext(call: string) {
      holds.set(call, (holds.get(call) ?? 0) + 1);
    },
    heldCount: () => held.length,
    releaseHeld() {
      const request = held.shift();
      if (request !== undefined) handle(request);
    },
    failNext(call: string, error: string) {
      failures.set(call, error);
    },
    calls: () => [...calls],
    clearCalls() {
      calls.length = 0;
    },
    push(message: unknown) {
      dispatch(message);
    },
    // What the plugin does when an agent calls canvas_edit: apply the ops, then push "changed".
    agentEdit(name: string, ops: unknown[]) {
      const result = applyOps(docFor(name), ops as Op[]);
      write(name, result.doc);
      dispatch({ push: "changed", name, rev: result.doc.rev });
      return result.added;
    },
    docs: () => Object.fromEntries([...docs].map(([name, doc]) => [name, doc])),
    noted: () => noted,
    opened: () => opened,
    presses: () => presses,
    pngParts: () => pngParts,
  },
});
