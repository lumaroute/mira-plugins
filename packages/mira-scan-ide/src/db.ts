// The plugin keeps its memory in the one database the CLI and the dashboard share: ~/.mira-scan/mira-scan.db.
// The CLI owns the schema (migration 0022 adds the ide_* tables). The plugin never creates or alters a table: when the
// database is missing or too old it runs the CLI once to make it, and if that does not help it says so and stores nothing.
//
// node:sqlite is loaded on first use, so a Node that lacks it can still load this file and print the version message.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { DatabaseSync } from "node:sqlite";
import type { RunCli } from "./run";

export const NEEDED_MIGRATION = "0022_shared_ide_storage.sql";

export const dbDir = (): string => path.join(os.homedir(), ".mira-scan");
export const dbPath = (): string => path.join(dbDir(), "mira-scan.db");
/** The one folder the plugin still needs for files (config backups, drafts). */
export const ideDir = (): string => path.join(dbDir(), "ide");

export const NOT_READY = "Mira Scan's shared database is not set up yet: run `mira-scan server list`, or reinstall Mira Scan.";

/** The database is missing, or the CLI that owns it has not migrated it to the plugin's schema. */
export class NotReadyError extends Error {
  constructor(message = NOT_READY) {
    super(message);
    this.name = "NotReadyError";
  }
}

function loadSqlite(): typeof import("node:sqlite") {
  // Node 22 prints "ExperimentalWarning: SQLite ..." on first load. A hook's stderr can be shown to the person, so drop only that one.
  const orig = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    const text = typeof w === "string" ? w : w.message;
    if (/SQLite/i.test(text)) return;
    return (orig as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    return require("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = orig;
  }
}

/** Opens the database and checks that the CLI has applied migration 0022. Throws NotReadyError when it has not. */
export function openReady(): DatabaseSync {
  const file = dbPath();
  if (!fs.existsSync(file)) throw new NotReadyError(); // never let sqlite create an empty file here
  const db = new (loadSqlite().DatabaseSync)(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
    let found: unknown;
    try {
      found = db.prepare("SELECT 1 AS x FROM _migrations WHERE name = ?").get(NEEDED_MIGRATION);
    } catch {
      throw new NotReadyError(); // no _migrations table: not a Mira Scan database yet
    }
    if (!found) throw new NotReadyError();
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/** The connection of the transaction running in this process, so a helper called inside `inTransaction` joins it. */
let active: DatabaseSync | undefined;

export function withDb<T>(fn: (db: DatabaseSync) => T): T {
  if (active) return fn(active);
  const db = openReady();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** One write transaction (BEGIN IMMEDIATE): other processes wait up to 5 s for it, so a read-modify-write is never lost. */
export function inTransaction<T>(fn: (db: DatabaseSync) => T): T {
  if (active) return fn(active);
  const db = openReady();
  try {
    db.exec("BEGIN IMMEDIATE");
    active = db;
    try {
      const out = fn(db);
      db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw e;
    }
  } finally {
    active = undefined;
    db.close();
  }
}

export const isReady = (): boolean => {
  try {
    openReady().close();
    return true;
  } catch {
    return false;
  }
};

export type Ensured = { ok: true } | { ok: false; message: string };

/** Ready, or made ready by running the CLI once (`server list` opens the database and migrates it). */
export async function ensureDatabase(run?: RunCli): Promise<Ensured> {
  if (isReady()) return { ok: true };
  try {
    const go = run ?? (require("./run") as typeof import("./run")).runCli;
    await go(["server", "list"], {}, AbortSignal.timeout(30_000));
  } catch {
    /* the re-check below decides */
  }
  return isReady() ? { ok: true } : { ok: false, message: NOT_READY };
}

/**
 * After the CLI registered a server under `name`: mark its row as the plugin's (origin, client, scope, fingerprint) and
 * point ide_servers.server_id at it. Not ready or no such row: nothing to link, nothing fails.
 */
export function linkServer(name: string, link: { client: string; scope: string; fingerprint: string }): void {
  try {
    inTransaction((db) => {
      db.prepare("UPDATE servers SET fingerprint = NULL WHERE fingerprint = ? AND name <> ?").run(link.fingerprint, name);
      db.prepare("UPDATE servers SET origin = 'plugin', client = ?, scope = ?, fingerprint = ? WHERE name = ?").run(link.client, link.scope, link.fingerprint, name);
      db.prepare("UPDATE ide_servers SET server_id = (SELECT id FROM servers WHERE fingerprint = ?) WHERE fingerprint = ?").run(link.fingerprint, link.fingerprint);
    });
  } catch {
    /* the link is a convenience for the dashboard; the scan result does not depend on it */
  }
}
