import { DatabaseSync } from "node:sqlite";

/** kagan/database over SQLite in memory, so tests run the plugin's real SQL. */
export function memoryDatabase() {
  const db = new DatabaseSync(":memory:");
  const done = [];
  return {
    db,
    migrated: () => done.length > 0,
    async migrate(statements) {
      for (const sql of statements.slice(done.length)) {
        db.exec(sql);
        done.push(sql);
      }
    },
    async query(sql, params) {
      return db.prepare(sql).all(...params);
    },
    async transaction(statements) {
      db.exec("BEGIN");
      try {
        for (const { sql, params } of statements) db.prepare(sql).run(...params);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
