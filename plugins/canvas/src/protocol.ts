import { arrayAt, booleanAt, each, enumAt, fail, has, node, nullableAt, numberAt, popPath, pushPath, recordAt, schema, strict, stringAt, type Schema } from "./schema.ts";

import { resultSchema, SAID_MAX } from "./cards.ts";
import { docSchema, opSchema, type Doc, type Op } from "./model.ts";

/** The web panel's id in kagan.json. `post` delivers to this panel. */
export const PANEL_ID = "canvas";

/** Largest base64 string the page sends in one `pngChunk`. Keeps each post under the 1 MiB cap. */
export const PNG_CHUNK_CHARS = 512 * 1024;

/** The most a PNG may decode to, as `writeClipboardPng` allows. */
export const PNG_MAX_BYTES = 8 * 1024 * 1024;

const MAX_COUNT = Number.MAX_SAFE_INTEGER;

const countValue = (value: unknown, key: string): number => numberAt(value, key, { int: true, min: 0, max: MAX_COUNT });
const canvasNameValue = (value: unknown, key: string): string => stringAt(value, key, 1, 200);
const threadIdValue = (value: unknown, key: string): string => stringAt(value, key, 1, 200);
const elementIdValue = (value: unknown, key: string): string => stringAt(value, key, 1, 60);

export type Heard = "sent" | "pasted" | "missed";
const HEARD_VALUES = ["sent", "pasted", "missed"] as const;

export type BoxBounds = { x: number; y: number; w: number; h: number };
export type Look = { name: string; box: BoxBounds };

function parseBounds(v: unknown): BoxBounds {
  const o = recordAt(v, null);
  strict(o, ["x", "y", "w", "h"]);
  return {
    x: numberAt(o.x, "x", { finite: true }),
    y: numberAt(o.y, "y", { finite: true }),
    w: numberAt(o.w, "w", { finite: true }),
    h: numberAt(o.h, "h", { finite: true }),
  };
}

function parseLook(v: unknown): Look {
  const o = recordAt(v, null);
  strict(o, ["name", "box"]);
  const name = canvasNameValue(o.name, "name");
  pushPath("box");
  const box = parseBounds(o.box);
  popPath();
  return { name, box };
}

const lookSchema = schema(parseLook);

function parseFields(v: unknown): Record<string, string | boolean> {
  const o = recordAt(v, null);
  const keys = Object.keys(o);
  if (keys.length > 40) fail(null, "Too many fields");
  const out: Record<string, string | boolean> = {};
  for (const key of keys) {
    pushPath(key);
    stringAt(key, null, 0, 60);
    const item = o[key];
    if (typeof item === "boolean") out[key] = item;
    else out[key] = stringAt(item, null, 0, 2000);
    popPath();
  }
  return out;
}

function parseSizes(v: unknown): { id: string; h: number }[] {
  const raw = arrayAt(v, null, 1, 500);
  return each(raw, (item) => {
    const o = recordAt(item, null);
    strict(o, ["id", "h"]);
    return { id: elementIdValue(o.id, "id"), h: numberAt(o.h, "h", { positive: true, max: 20_000 }) };
  });
}

function parseResults(v: unknown): { item: number; works: boolean; note?: string }[] {
  const raw = arrayAt(v, null, 1, 40);
  return each(raw, (item) => node(resultSchema, item));
}

function parsePageRequest(v: unknown): PageRequest {
  const o = recordAt(v, null);
  const call = o.call;
  if (call === undefined) fail("call", "is missing");
  if (typeof call !== "string") fail("call", "must be a string");
  const id = countValue(o.id, "id");
  switch (call) {
    case "open": {
      strict(o, ["id", "call", "threadId", "name"]);
      return {
        id,
        call,
        ...(has(o, "threadId") ? { threadId: threadIdValue(o.threadId, "threadId") } : {}),
        ...(has(o, "name") ? { name: canvasNameValue(o.name, "name") } : {}),
      };
    }
    case "list":
      strict(o, ["id", "call"]);
      return { id, call };
    case "context":
      strict(o, ["id", "call"]);
      return { id, call };
    case "apply": {
      strict(o, ["id", "call", "name", "ops"]);
      const name = canvasNameValue(o.name, "name");
      const raw = arrayAt(o.ops, "ops", 1, 500);
      pushPath("ops");
      const ops = each(raw, (item) => node(opSchema, item)) as Op[];
      popPath();
      return { id, call, name, ops };
    }
    case "undo":
    case "redo":
    case "delete":
      strict(o, ["id", "call", "name"]);
      return { id, call, name: canvasNameValue(o.name, "name") };
    case "pngChunk": {
      strict(o, ["id", "call", "upload", "index", "last", "data"]);
      return {
        id,
        call,
        upload: stringAt(o.upload, "upload", 1, 64),
        index: countValue(o.index, "index"),
        last: booleanAt(o.last, "last"),
        data: stringAt(o.data, "data", 1, PNG_CHUNK_CHARS),
      };
    }
    case "measure": {
      strict(o, ["id", "call", "name", "sizes"]);
      const name = canvasNameValue(o.name, "name");
      pushPath("sizes");
      const sizes = parseSizes(o.sizes);
      popPath();
      return { id, call, name, sizes };
    }
    case "note":
      strict(o, ["id", "call", "name", "element"]);
      return { id, call, name: canvasNameValue(o.name, "name"), element: elementIdValue(o.element, "element") };
    case "answer": {
      strict(o, ["id", "call", "name", "element", "pick", "text", "results"]);
      const result: PageRequest = {
        id,
        call,
        name: canvasNameValue(o.name, "name"),
        element: elementIdValue(o.element, "element"),
      };
      if (has(o, "pick")) result.pick = stringAt(o.pick, "pick", 0, 32);
      if (has(o, "text")) result.text = stringAt(o.text, "text", 0, SAID_MAX);
      if (has(o, "results")) {
        pushPath("results");
        result.results = parseResults(o.results);
        popPath();
      }
      return result;
    }
    case "press": {
      strict(o, ["id", "call", "name", "element", "action", "value", "fields"]);
      pushPath("fields");
      const fields = parseFields(o.fields);
      popPath();
      return {
        id,
        call,
        name: canvasNameValue(o.name, "name"),
        element: elementIdValue(o.element, "element"),
        action: stringAt(o.action, "action", 1, 200),
        ...(has(o, "value") ? { value: stringAt(o.value, "value", 0, 2000) } : {}),
        fields,
      };
    }
    case "image":
      strict(o, ["id", "call", "file", "part"]);
      return { id, call, file: stringAt(o.file, "file", 1, 100), part: countValue(o.part, "part") };
    default:
      fail("call", "must be one of: open, list, context, apply, undo, redo, delete, pngChunk, measure, note, answer, press, image");
  }
}

export const pageRequestSchema = schema(parsePageRequest);

export type PageRequest = { id: number } & (
  | { call: "open"; threadId?: string; name?: string }
  | { call: "list" }
  | { call: "context" }
  | { call: "apply"; name: string; ops: Op[] }
  | { call: "undo"; name: string }
  | { call: "redo"; name: string }
  | { call: "delete"; name: string }
  | { call: "pngChunk"; upload: string; index: number; last: boolean; data: string }
  | { call: "measure"; name: string; sizes: { id: string; h: number }[] }
  | { call: "note"; name: string; element: string }
  | { call: "answer"; name: string; element: string; pick?: string; text?: string; results?: { item: number; works: boolean; note?: string }[] }
  | { call: "press"; name: string; element: string; action: string; value?: string; fields: Record<string, string | boolean> }
  | { call: "image"; file: string; part: number }
);

export type PluginMessage =
  | { reply: number; ok: true; value?: unknown }
  | { reply: number; ok: false; error: string }
  | { push: "changed"; name: string; rev: number }
  | { push: "moved"; threadId: string; name: string }
  | { push: "look"; name: string; box: BoxBounds }
  | { push: "context"; threadId: string | null; projectId: string | null };

function parsePluginMessage(v: unknown): PluginMessage {
  const o = recordAt(v, null);
  if (has(o, "reply")) {
    const reply = countValue(o.reply, "reply");
    const ok = booleanAt(o.ok, "ok");
    if (ok) {
      strict(o, ["reply", "ok", "value"]);
      return { reply, ok: true, ...(has(o, "value") ? { value: o.value } : {}) };
    }
    strict(o, ["reply", "ok", "error"]);
    return { reply, ok: false, error: stringAt(o.error, "error", 0, 2000) };
  }
  if (has(o, "push")) {
    switch (o.push) {
      case "changed":
        strict(o, ["push", "name", "rev"]);
        return { push: "changed", name: canvasNameValue(o.name, "name"), rev: countValue(o.rev, "rev") };
      case "moved":
        strict(o, ["push", "threadId", "name"]);
        return { push: "moved", threadId: threadIdValue(o.threadId, "threadId"), name: canvasNameValue(o.name, "name") };
      case "look": {
        strict(o, ["push", "name", "box"]);
        const name = canvasNameValue(o.name, "name");
        pushPath("box");
        const box = parseBounds(o.box);
        popPath();
        return { push: "look", name, box };
      }
      case "context": {
        strict(o, ["push", "threadId", "projectId"]);
        pushPath("threadId");
        const threadId = nullableAt(o.threadId, (value) => stringAt(value, null));
        popPath();
        pushPath("projectId");
        const projectId = nullableAt(o.projectId, (value) => stringAt(value, null));
        popPath();
        return { push: "context", threadId, projectId };
      }
      default:
        fail("push", "must be one of: changed, moved, look, context");
    }
  }
  fail(null, "expected a reply or a push");
}

export const pluginMessageSchema = schema(parsePluginMessage);

function strictDoc(v: unknown): Doc {
  return node(docSchema, v);
}

function parseStringList(v: unknown): string[] {
  const raw = arrayAt(v, null);
  return each(raw, (item) => stringAt(item, null));
}

function parseNullableString(v: unknown): string | null {
  const o = v;
  return o === null ? null : stringAt(o, null);
}

export const valueSchemas = {
  open: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["name", "doc"]);
    const name = stringAt(o.name, "name");
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { name, doc: parsed };
  }),
  list: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["names"]);
    pushPath("names");
    const names = parseStringList(o.names);
    popPath();
    return { names };
  }),
  context: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["threadId", "projectId", "look"]);
    pushPath("threadId");
    const threadId = parseNullableString(o.threadId);
    popPath();
    pushPath("projectId");
    const projectId = parseNullableString(o.projectId);
    popPath();
    let look: Look | null = null;
    if (o.look !== null) {
      pushPath("look");
      look = node(lookSchema, o.look);
      popPath();
    }
    return { threadId, projectId, look };
  }),
  apply: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc", "added"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    pushPath("added");
    const added = parseStringList(o.added);
    popPath();
    return { doc: parsed, added };
  }),
  undo: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { doc: parsed };
  }),
  redo: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { doc: parsed };
  }),
  delete: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["names"]);
    pushPath("names");
    const names = parseStringList(o.names);
    popPath();
    return { names };
  }),
  pngChunk: schema((v) => {
    const o = recordAt(v, null);
    strict(o, []);
    return {};
  }),
  measure: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { doc: parsed };
  }),
  note: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["heard"]);
    return { heard: enumAt(HEARD_VALUES, o.heard, "heard") };
  }),
  answer: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["doc", "heard"]);
    pushPath("doc");
    const parsed = strictDoc(o.doc);
    popPath();
    return { doc: parsed, heard: enumAt(HEARD_VALUES, o.heard, "heard") };
  }),
  press: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["heard"]);
    return { heard: enumAt(HEARD_VALUES, o.heard, "heard") };
  }),
  image: schema((v) => {
    const o = recordAt(v, null);
    strict(o, ["type", "parts", "data"]);
    return { type: stringAt(o.type, "type"), parts: countValue(o.parts, "parts"), data: stringAt(o.data, "data") };
  }),
} as const;

export type PageReply<C extends keyof typeof valueSchemas> = (typeof valueSchemas)[C] extends Schema<infer T> ? T : never;

export { lookSchema };
