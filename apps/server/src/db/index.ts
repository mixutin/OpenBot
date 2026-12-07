/** Opens the OpenBot database in the data folder and applies migrations. */
import fs from "node:fs";
import path from "node:path";
import { migrate } from "./migrations.js";
import { Db } from "./sqlite.js";

export { Db, type Param, type Params } from "./sqlite.js";
export { MIGRATIONS, migrate } from "./migrations.js";

export const DB_FILE = "openbot.db";

/** Open (and create/migrate) the database. Pass ":memory:" as dataDir for tests. */
export function openDatabase(dataDir: string): Db {
  let file = ":memory:";
  if (dataDir !== ":memory:") {
    fs.mkdirSync(dataDir, { recursive: true });
    file = path.join(dataDir, DB_FILE);
  }
  const db = new Db(file);
  try {
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** Current time as an ISO string; all timestamps are stored like this. */
export const nowIso = (): string => new Date().toISOString();

/** Booleans are stored as 0/1. */
export const bool = (v: boolean): number => (v ? 1 : 0);

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
