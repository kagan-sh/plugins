import type { CanvasRows, Stack, StepChange } from "./rows.ts";

type Statement = { sql: string; params: unknown[] };

/** The kagan database calls the canvas adapter needs. Tests pass SQLite in memory. */
export type SqlDatabase = {
  migrate(statements: string[]): Promise<unknown>;
  query(sql: string, params: unknown[]): Promise<Record<string, unknown>[]>;
  transaction(statements: Statement[]): Promise<void>;
};

/**
 * The table 0.1.6 created. Keep this statement exactly: `migrate` is append-only, and saved
 * canvases load from this table. `history` and `future` held the undo stacks before 2.0.0.
 */
export const CREATE_DIAGRAMS = `CREATE TABLE IF NOT EXISTS diagrams (
      name TEXT PRIMARY KEY,
      doc TEXT NOT NULL,
      history TEXT NOT NULL,
      future TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`;

// One row per undo step, so an edit writes one step and reads none.
const CREATE_STEPS = `CREATE TABLE steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      stack TEXT NOT NULL,
      elements TEXT NOT NULL
    )`;
const INDEX_STEPS = "CREATE INDEX steps_by_canvas ON steps (name, stack, id)";
/** SQLite moves the old stacks: they can hold more JSON than the plugin may parse in one go. */
const moveStack = (stack: Stack) => `INSERT INTO steps (name, stack, elements)
      SELECT diagrams.name, '${stack}', step.value
      FROM diagrams, json_each(CASE WHEN json_valid(${stack}) THEN ${stack} ELSE '[]' END) AS step
      WHERE step.type = 'array' ORDER BY diagrams.name, step.id`;
const EMPTY_STACKS = "UPDATE diagrams SET history = '[]', future = '[]'";

const CREATE_THREAD_CANVASES = "CREATE TABLE thread_canvases (thread TEXT PRIMARY KEY, canvas TEXT NOT NULL)";

export const MIGRATIONS = [CREATE_DIAGRAMS, CREATE_STEPS, INDEX_STEPS, moveStack("history"), moveStack("future"), EMPTY_STACKS, CREATE_THREAD_CANVASES];

const addStep = (name: string, stack: Stack, elements: string): Statement => ({
  sql: "INSERT INTO steps (name, stack, elements) VALUES (?, ?, ?)",
  params: [name, stack, elements],
});

function stepStatements(name: string, change: StepChange): Statement[] {
  if ("take" in change) return [{ sql: "DELETE FROM steps WHERE id = ?", params: [change.take.id] }, addStep(name, change.to, change.push)];
  return [
    { sql: "DELETE FROM steps WHERE name = ? AND stack = 'future'", params: [name] },
    addStep(name, "history", change.push),
    {
      sql: `DELETE FROM steps WHERE name = ? AND stack = 'history' AND id NOT IN
        (SELECT id FROM steps WHERE name = ? AND stack = 'history' ORDER BY id DESC LIMIT ?)`,
      params: [name, name, change.depth],
    },
  ];
}

/** kagan's SQLite as the canvas store's row source. */
export function createSqlRows(db: SqlDatabase): CanvasRows {
  return {
    migrate: () => db.migrate(MIGRATIONS),
    async get(name) {
      const rows = await db.query("SELECT doc FROM diagrams WHERE name = ?", [name]);
      return rows[0] === undefined ? undefined : String(rows[0].doc);
    },
    async names() {
      const rows = await db.query("SELECT name FROM diagrams ORDER BY updated_at DESC", []);
      return rows.map((item) => String(item.name));
    },
    save(name, doc, updatedAt, steps) {
      return db.transaction([
        {
          sql: `INSERT INTO diagrams (name, doc, history, future, updated_at) VALUES (?, ?, '[]', '[]', ?)
        ON CONFLICT(name) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
          params: [name, doc, updatedAt],
        },
        ...(steps === undefined ? [] : stepStatements(name, steps)),
      ]);
    },
    saveDoc(name, doc) {
      return db.transaction([{ sql: "UPDATE diagrams SET doc = ? WHERE name = ?", params: [doc, name] }]);
    },
    async last(name, stack) {
      const rows = await db.query("SELECT id, elements FROM steps WHERE name = ? AND stack = ? ORDER BY id DESC LIMIT 1", [name, stack]);
      return rows[0] === undefined ? undefined : { id: Number(rows[0].id), elements: String(rows[0].elements) };
    },
    remove(names) {
      const holding = { diagrams: "name", steps: "name", thread_canvases: "canvas" };
      return db.transaction(names.flatMap((name) => Object.entries(holding).map(([table, column]) => ({ sql: `DELETE FROM ${table} WHERE ${column} = ?`, params: [name] }))));
    },
    async canvasOf(threadId) {
      const rows = await db.query("SELECT canvas FROM thread_canvases WHERE thread = ?", [threadId]);
      return rows[0] === undefined ? undefined : String(rows[0].canvas);
    },
    keep(threadId, name) {
      return db.transaction([{ sql: "INSERT INTO thread_canvases (thread, canvas) VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET canvas = excluded.canvas", params: [threadId, name] }]);
    },
  };
}
