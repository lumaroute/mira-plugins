// A copy of what `mira-scan` said about each server, kept so a hook can answer in milliseconds instead of
// starting the CLI on every tool call. It copies the CLI's result as it was given. It adds no judgement.
// It holds no secrets: no env values, no header values, no evidence text.
// Stored in the shared database, table ide_kv: key `results` (per-fingerprint latest result) and key `allowed`.
import type { DatabaseSync } from "node:sqlite";
import { ideDir, inTransaction, withDb } from "./db";

export type Verdict = "allow" | "review" | "block";

export interface ResultRecord {
  client: string;
  name: string;
  /** What runs (see discover.ts). A changed command or URL is a different fingerprint, so it has no record. */
  fingerprint: string;
  /** Mira Scan's machine value, when its answer had one (--json). */
  verdict?: Verdict;
  /** The words Mira Scan printed: NOTHING FOUND, CHECK or PROBLEMS FOUND. */
  result: string;
  counts?: { critical: number; warning: number; info: number };
  runId?: string;
  scannedAt: string;
  /** A few "RULE-ID: message" lines copied from Mira Scan's findings, for pop-ups. */
  top: string[];
}

export interface Allowance {
  /** The verdict at the time the person allowed it. A different verdict later cancels the allowance. */
  verdict: Verdict;
  at: string;
}

export interface Store {
  version: 1;
  results: Record<string, ResultRecord>;
  allowed: Record<string, Allowance>;
}

export const emptyStore = (): Store => ({ version: 1, results: {}, allowed: {} });

const WORDS: Record<string, Verdict> = { "NOTHING FOUND": "allow", CHECK: "review", "PROBLEMS FOUND": "block" };

/** The machine value, from the record or (for an older Mira Scan without --json) from its words. */
export const verdictOf = (r: ResultRecord): Verdict | undefined => r.verdict ?? WORDS[r.result.trim().toUpperCase()];

export interface Loaded {
  store: Store;
  /** Set when the database cannot be read. A hook then asks, and a writer refuses to overwrite it. */
  error?: string;
}

/** The one folder the plugin still needs for files (backups, drafts). Everything else is in the database. */
export const dataDir = (): string => ideDir();

const readKey = <T>(db: DatabaseSync, key: string): T | undefined => {
  const row = db.prepare("SELECT value_json FROM ide_kv WHERE key = ?").get(key) as { value_json: string } | undefined;
  return row ? (JSON.parse(row.value_json) as T) : undefined;
};

function readStore(db: DatabaseSync): Store {
  return { version: 1, results: readKey<Store["results"]>(db, "results") ?? {}, allowed: readKey<Store["allowed"]>(db, "allowed") ?? {} };
}

export function loadStore(): Loaded {
  try {
    return { store: withDb(readStore) };
  } catch (e) {
    return { store: emptyStore(), error: e instanceof Error ? e.message : String(e) };
  }
}

function writeStore(db: DatabaseSync, store: Store): void {
  const put = db.prepare("INSERT INTO ide_kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at");
  const now = new Date().toISOString();
  put.run("results", JSON.stringify(store.results), now);
  put.run("allowed", JSON.stringify(store.allowed), now);
}

export function saveStore(store: Store): void {
  inTransaction((db) => writeStore(db, store));
}

/** Read, change and write in one transaction. Inside `withState` it joins that transaction. */
export function updateStore(change: (s: Store) => void): Store {
  return inTransaction((db) => {
    const store = readStore(db);
    change(store);
    writeStore(db, store);
    return store;
  });
}

export function recordResult(rec: ResultRecord): void {
  updateStore((s) => {
    s.results[rec.fingerprint] = rec;
    // An allowance only holds for the verdict it was given under.
    const a = s.allowed[rec.fingerprint];
    if (a && a.verdict !== verdictOf(rec)) delete s.allowed[rec.fingerprint];
  });
}
