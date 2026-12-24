// Only the kagan calls this plugin uses. `kg plugin types` writes the full set; keep these in line with it.

declare module "kagan/jobs" {
  export type Job = { id: string; kind: string; [field: string]: unknown };
  export function next(): Promise<Job>;
  export function reply(id: string, value: unknown): void;
  export function fail(id: string, message: string): void;
}

declare module "kagan/panel" {
  export function post(panelId: string, message: unknown): Promise<void>;
}

declare module "kagan/host" {
  export type Context = { threadId?: string; projectId?: string; focused: boolean; theme: "light" | "dark" };
  export function context(): Context;
  export function onContextChanged(): Promise<Context>;
  export function openPanel(panelId: string, props?: unknown): Promise<void>;
  /** Whether any kagan window shows that thread. */
  export function threadOnScreen(threadId: string): boolean;
  export function pasteIntoThread(threadId: string, text: string): Promise<void>;
  export function writeClipboardPng(pngBase64: string): void;
  /** The plugin's one line in the activity strip, or null to hide it. */
  export function setStatus(text: string | null, options?: { tone?: "quiet" | "busy" | "needs" | "failed"; tooltip?: string }): void;
  export function log(level: string, message: string): void;
}

declare module "kagan/threads" {
  export type Thread = { id: string; projectId: string; title: string; status: string; /** Null for a program kagan does not know as an agent, such as a shell. */ agent: string | null };
  export type Project = { id: string; name: string };
  export function get(id: string): Promise<Thread>;
  /** Types the text and presses Enter. */
  export function send(id: string, text: string): Promise<void>;
  export function project(id: string): Promise<Project>;
  export function projects(): Promise<Project[]>;
}

declare module "kagan/database" {
  export function migrate(statements: string[]): Promise<void>;
  export function query(sql: string, params: unknown[]): Promise<Record<string, unknown>[]>;
  export function transaction(statements: { sql: string; params: unknown[] }[]): Promise<void>;
}

declare module "kagan/chat" {
  export function send(threadId: string, text: string): Promise<void>;
}

/** kagan's `process` also names the plugin's data folder. */
declare namespace NodeJS {
  interface Process {
    dataDir: string;
  }
}
