import type { DatabaseSync } from "node:sqlite";
import type { SqlDatabase } from "../src/host/sql.ts";

export function memoryDatabase(): SqlDatabase & { db: DatabaseSync; migrated(): boolean };
