/** A tiny boundary validator: no parser build, no code generation, and the same safeParse shape the callers use. */

export type Key = string | number | null;
export type Path = (string | number)[];
export type Issue = { path: Path; message: string };
export type Result<T> = { success: true; data: T } | { success: false; error: { issues: Issue[] } };

export const RUN = Symbol("run");

export type Schema<T> = {
  safeParse(value: unknown): Result<T>;
  parse(value: unknown): T;
  [RUN]: (value: unknown) => T;
};

class Invalid extends Error {
  readonly issue: Issue;
  constructor(issue: Issue) {
    super(issue.message);
    this.issue = issue;
  }
}

let trace: Path = [];

export function pushPath(key: Path[number]): void {
  trace.push(key);
}

export function popPath(): void {
  trace.pop();
}

export function fail(key: Key, message: string): never {
  throw new Invalid({ path: key === null ? trace.slice() : [...trace, key], message });
}

export function schema<T>(parse: (value: unknown) => T): Schema<T> {
  return {
    safeParse(value) {
      trace = [];
      try {
        return { success: true, data: parse(value) };
      } catch (error) {
        trace = [];
        if (error instanceof Invalid) return { success: false, error: { issues: [error.issue] } };
        throw error;
      }
    },
    parse(value) {
      trace = [];
      try {
        return parse(value);
      } catch (error) {
        trace = [];
        if (error instanceof Invalid) throw new Error(error.issue.message);
        throw error;
      }
    },
    [RUN]: parse,
  };
}

export function node<T>(element: Schema<T>, value: unknown): T {
  return element[RUN](value);
}

export type Obj = Record<string, unknown>;

export function isObj(value: unknown): value is Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Counts what a person calls a character: an emoji is one, as zod counted before. */
function codePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

export function has(o: Obj, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, key) && o[key] !== undefined;
}

export function recordAt(value: unknown, key: Key): Obj {
  if (value === undefined) fail(key, "is missing");
  if (!isObj(value)) fail(key, "expected an object");
  return value;
}

export function strict(o: Obj, allowed: readonly string[]): void {
  for (const key of Object.keys(o)) {
    if (!allowed.includes(key)) fail(key, `unknown key "${key}"`);
  }
}

export function stringAt(value: unknown, key: Key, min = 0, max = Number.POSITIVE_INFINITY): string {
  if (value === undefined) fail(key, "is missing");
  if (typeof value !== "string") fail(key, "expected a string");
  const tooShort = value.length < min || (min > 1 && value.length < min * 2 && codePoints(value) < min);
  if (tooShort) fail(key, min === 1 ? "must not be empty" : `must be at least ${min} characters`);
  if (value.length > max && codePoints(value) > max) fail(key, max === 1 ? "must be at most 1 character" : `must be at most ${max} characters`);
  return value;
}

export function numberAt(
  value: unknown,
  key: Key,
  options: { int?: boolean; min?: number; max?: number; positive?: boolean; finite?: boolean } = {},
): number {
  if (value === undefined) fail(key, "is missing");
  if (typeof value !== "number" || Number.isNaN(value) || (options.finite !== false && !Number.isFinite(value))) fail(key, "expected a number");
  if (options.int === true && !Number.isSafeInteger(value)) fail(key, "expected a whole number");
  if (options.positive === true && value <= 0) fail(key, "must be greater than 0");
  if (options.min !== undefined && value < options.min) fail(key, `must be at least ${options.min}`);
  if (options.max !== undefined && value > options.max) fail(key, `must be at most ${options.max}`);
  return value;
}

export function booleanAt(value: unknown, key: Key): boolean {
  if (value === undefined) fail(key, "is missing");
  if (typeof value !== "boolean") fail(key, "expected true or false");
  return value;
}

export function literalAt<T extends string | number | boolean>(expected: T, value: unknown, key: Key): T {
  if (value === undefined) fail(key, "is missing");
  if (value !== expected) fail(key, `expected ${JSON.stringify(expected)}`);
  return value as T;
}

export function nullableAt<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value);
}

export function enumAt<T extends string>(values: readonly T[], value: unknown, key: Key, message?: string): T {
  if (value === undefined) fail(key, "is missing");
  if (typeof value !== "string" || !(values as readonly string[]).includes(value))
    fail(key, message ?? `must be one of: ${values.join(", ")}`);
  return value as T;
}

export function regexAt(value: unknown, key: Key, pattern: RegExp, message: string, min = 0, max = Number.POSITIVE_INFINITY): string {
  const text = stringAt(value, key, min, max);
  if (!pattern.test(text)) fail(key, message);
  return text;
}

export function arrayAt(value: unknown, key: Key, min = 0, max = Number.POSITIVE_INFINITY): unknown[] {
  if (value === undefined) fail(key, "is missing");
  if (!Array.isArray(value)) fail(key, "expected a list");
  if (value.length < min) fail(key, min === 1 ? "needs at least one item" : `needs at least ${min} items`);
  if (value.length > max) fail(key, max === 1 ? "takes at most one item" : `takes at most ${max} items`);
  return value;
}

export function each<T>(items: unknown[], parse: (item: unknown, index: number) => T): T[] {
  const out: T[] = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    pushPath(i);
    out[i] = parse(items[i], i);
    popPath();
  }
  return out;
}

export function arraySchema<T>(element: Schema<T>, min = 0, max = Number.POSITIVE_INFINITY): Schema<T[]> {
  return schema((value) => {
    const list = arrayAt(value, null, min, max);
    return each(list, (item) => node(element, item));
  });
}
