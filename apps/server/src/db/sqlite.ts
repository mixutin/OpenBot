/**
 * Thin typed wrapper over node:sqlite's DatabaseSync.
 *
 * node:sqlite prints an ExperimentalWarning when first loaded. We load it
 * through createRequire with process.emitWarning patched for that moment,
 * hiding only that one warning.
 */
import { createRequire } from "node:module";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

type SqliteModule = typeof import("node:sqlite");

let sqlite: SqliteModule | undefined;

function isSqliteWarning(warning: string | Error, args: unknown[]): boolean {
  const message = typeof warning === "string" ? warning : warning.message;
  const type = typeof warning === "string" ? (typeof args[0] === "string" ? args[0] : (args[0] as { type?: string } | undefined)?.type) : warning.name;
  return type === "ExperimentalWarning" && /sqlite/i.test(message);
}

function loadSqlite(): SqliteModule {
  if (sqlite) return sqlite;
  const original = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...args: unknown[]) {
    if (isSqliteWarning(warning, args)) return;
    return (original as (...a: unknown[]) => void).call(process, warning, ...args);
  } as typeof process.emitWarning;
  try {
    sqlite = createRequire(import.meta.url)("node:sqlite") as SqliteModule;
  } finally {
    process.emitWarning = original;
  }
  return sqlite;
}

export type Param = SQLInputValue;
/** Positional parameters, or a single object of named ones ($name / :name / @name). */
export type Params = Param[] | [Record<string, Param>];

export class Db {
  readonly raw: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();
  private depth = 0;

  constructor(file: string) {
    const { DatabaseSync } = loadSqlite();
    this.raw = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: 5000 });
    this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  get<T>(sql: string, ...params: Params): T | undefined {
    return (this.stmt(sql).get as (...p: unknown[]) => unknown)(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: Params): T[] {
    return (this.stmt(sql).all as (...p: unknown[]) => unknown)(...params) as T[];
  }

  run(sql: string, ...params: Params): { changes: number } {
    const res = (this.stmt(sql).run as (...p: unknown[]) => { changes: number | bigint })(...params);
    return { changes: Number(res.changes) };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /** Run fn in a transaction (nested calls use savepoints). Rolls back if fn throws. */
  transaction<T>(fn: () => T): T {
    const savepoint = `sp${this.depth}`;
    this.raw.exec(this.depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.depth++;
    try {
      const result = fn();
      this.depth--;
      this.raw.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
      return result;
    } catch (err) {
      this.depth--;
      this.raw.exec(this.depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw err;
    }
  }

  close(): void {
    this.cache.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}
