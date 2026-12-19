// @ts-check
// A faithful stand-in for kagan/database, backed by Node's built-in SQLite.
// Migrations are recorded by exact text at their position, as the host does, and a
// changed or removed statement is refused the same way.
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(":memory:");

function history() {
  db.exec("CREATE TABLE IF NOT EXISTS _kagan_migrations (position INTEGER PRIMARY KEY, sql TEXT NOT NULL)");
  return db.prepare("SELECT sql FROM _kagan_migrations ORDER BY position").all().map(row => String(row.sql));
}

/** Applies and records the given statements, as an older release of the plugin would have. */
export function seedMigrations(statements) {
  db.exec("CREATE TABLE IF NOT EXISTS _kagan_migrations (position INTEGER PRIMARY KEY, sql TEXT NOT NULL)");
  statements.forEach((sql, position) => {
    db.exec(sql);
    db.prepare("INSERT INTO _kagan_migrations (position, sql) VALUES (?, ?)").run(position, sql);
  });
}

export async function migrate(statements) {
  const applied = history();
  if (applied.some((sql, at) => statements[at] !== sql)) throw new Error("applied migrations cannot be changed or removed");
  for (let position = applied.length; position < statements.length; position++) {
    db.exec(statements[position]);
    db.prepare("INSERT INTO _kagan_migrations (position, sql) VALUES (?, ?)").run(position, statements[position]);
  }
}

export async function query(sql, params = []) {
  return db.prepare(sql).all(...params);
}

export async function run(sql, params = []) {
  const result = db.prepare(sql).run(...params);
  return { changes: Number(result.changes), lastId: Number(result.lastInsertRowid) };
}

export async function transaction(statements) {
  db.exec("BEGIN");
  try {
    for (const statement of statements) {
      if (typeof statement === "string") db.exec(statement);
      else db.prepare(statement.sql).run(...(statement.params ?? []));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
