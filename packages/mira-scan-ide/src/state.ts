// What the plugin remembers about each server's tool list: the baseline the person accepted, which versions it has
// seen, and what the person did about them. It lives in the shared database (see db.ts):
//   ServerState  -> ide_servers (one row per fingerprint; lists and objects are JSON text in the *_json columns)
//   Observed     -> ide_versions (one row per fingerprint + hash; the tool list itself is snapshot_json)
//   Ticket       -> ide_tickets
// It holds no secret: no env values, no header values. Tool text (the server's public list) is kept for diffs.
//
// The database is not signed. Anyone who can write the person's files can edit it. That is a known limit.
//
// Two hooks can run at the same moment (two IDE windows), so every read-modify-write goes through `withState`,
// which is one SQLite write transaction (BEGIN IMMEDIATE).
import type { DatabaseSync } from "node:sqlite";
import { inTransaction, NotReadyError, withDb } from "./db";
import type { Verdict } from "./results";
import type { Snapshot } from "./snapshot";

export interface Baseline {
  hash: string;
  acceptedAt: string;
  /** "person": someone accepted it. "first-use-clean": the first scan found nothing, so it was set automatically. */
  how: "person" | "first-use-clean";
}

export interface Observed {
  firstSeen: string;
  lastSeen: string;
  /** What Mira Scan said about a scan of exactly this version, if one ran. */
  verdict?: Verdict;
  result?: string;
  counts?: { critical: number; warning: number; info: number };
  top?: string[];
  scannedAt?: string;
  /** When a scan of this version was last tried, whether or not it gave a result. Stops a failing scan from repeating on every call. */
  scanTriedAt?: string;
  /** Sessions in which we asked about this version. */
  askedSessions: string[];
  /** Sessions in which the person went ahead after we asked. */
  proceededSessions: string[];
  /** Sessions in which the IDE approved without a person (bypass mode). Not counted as a dismissal. */
  autoApproved: string[];
  /** How many sessions the person has gone ahead, or said "dismiss". Two means we stop reminding (unless PROBLEMS FOUND). */
  dismissed: number;
  blocked?: boolean;
  /** An unprobed version only: the person accepted it. */
  accepted?: boolean;
  /** Sessions in which we asked and have not yet seen the tool run, with the time we asked. */
  pending?: Record<string, string>;
  /** When the person last answered through guard_decide, accept, dismiss or block. */
  answeredAt?: string;
  /** The Mira Scan run that scanned this version (ide_versions.run_id), when the CLI reported one. */
  runId?: string;
}

export interface ServerState {
  name: string;
  client: string;
  /** Another server with this name and client already had a baseline, but ran something else. First use cannot set one. */
  noTofu?: boolean;
  /** Other names this fingerprint has had (the same program under another name or in another tool). */
  aliases?: string[];
  baseline?: Baseline;
  history: Baseline[];
  observed: Record<string, Observed>;
  lastProbe?: { at: string; ok: boolean; hash?: string; error?: string; /** The session that read it. A local server's read is reused only in that session. */ session?: string };
  /** Time of the last probe that worked, and its hash. Kept when a later probe fails. */
  lastGood?: { at: string; hash: string };
  /**
   * The person ran --run-commands for this fingerprint, so a hook may start it to read its tool list. `origins` names
   * the config entries it was given for (file and place in the file). Consent saved before origins were kept has none.
   */
  consent?: { startStdio: boolean; at: string; origins?: Origin[] };
  /** Project entries the person scanned with --trust-project, pinned to the entry exactly as it was written then. */
  trust?: Array<Origin & { raw: string; at: string }>;
  /** Sessions in which we already said "could not read its tool list". */
  probeWarnedSessions: string[];
}

/** Where a config entry sits: its scope, its file, and its place in the file. */
export interface Origin {
  scope: string;
  file: string;
  entry: string;
}

/** One-time permission for guard_decide to apply a decision the agent named, after the IDE showed the person that exact question. */
export interface Ticket {
  fingerprint: string;
  hash: string;
  decision: "accept" | "dismiss" | "block";
  at: string;
}

export interface DriftState {
  version: 2;
  servers: Record<string, ServerState>;
  tickets: Ticket[];
}

export const emptyState = (): DriftState => ({ version: 2, servers: {}, tickets: [] });

export const newServerState = (name: string, client: string): ServerState => ({ name, client, history: [], observed: {}, probeWarnedSessions: [] });
export const newObserved = (now: string): Observed => ({ firstSeen: now, lastSeen: now, askedSessions: [], proceededSessions: [], autoApproved: [], dismissed: 0 });

export interface LoadedState {
  state: DriftState;
  /** The database cannot be used (not set up, locked, damaged). A hook then asks, and a writer refuses to go on. */
  error?: string;
}

type Row = Record<string, string | number | null | bigint | Uint8Array>;
const json = <T>(v: unknown, fallback: T): T => (typeof v === "string" ? (JSON.parse(v) as T) : fallback);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const text = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));

function readState(db: DatabaseSync): DriftState {
  const state = emptyState();
  for (const r of db.prepare("SELECT * FROM ide_servers").all() as Row[]) {
    const s: ServerState = { name: r.name as string, client: r.client as string, history: json(r.history_json, []), observed: {}, probeWarnedSessions: json(r.probe_warned_sessions_json, []) };
    if (r.no_tofu) s.noTofu = true;
    const aliases = json<string[]>(r.aliases_json, []);
    if (aliases.length) s.aliases = aliases;
    if (r.baseline_hash) s.baseline = { hash: r.baseline_hash as string, acceptedAt: r.baseline_at as string, how: r.baseline_how as Baseline["how"] };
    if (r.last_probe_json) s.lastProbe = json(r.last_probe_json, undefined);
    if (r.last_good_json) s.lastGood = json(r.last_good_json, undefined);
    if (r.consent_json) s.consent = json(r.consent_json, undefined);
    if (r.trust_json) s.trust = json(r.trust_json, undefined);
    state.servers[r.fingerprint as string] = s;
  }
  for (const r of db.prepare("SELECT * FROM ide_versions").all() as Row[]) {
    const s = state.servers[r.fingerprint as string];
    if (!s) continue;
    const o: Observed = { firstSeen: r.first_seen as string, lastSeen: r.last_seen as string, askedSessions: json(r.asked_sessions_json, []), proceededSessions: json(r.proceeded_sessions_json, []), autoApproved: json(r.auto_approved_json, []), dismissed: Number(r.dismissed) };
    if (r.verdict) o.verdict = r.verdict as Verdict;
    if (r.result !== null) o.result = r.result as string;
    if (r.counts_json) o.counts = json(r.counts_json, undefined);
    if (r.top_json) o.top = json(r.top_json, undefined);
    if (r.run_id) o.runId = r.run_id as string;
    if (r.scanned_at) o.scannedAt = r.scanned_at as string;
    if (r.scan_tried_at) o.scanTriedAt = r.scan_tried_at as string;
    if (r.blocked) o.blocked = true;
    if (r.accepted) o.accepted = true;
    if (r.pending_json) o.pending = json(r.pending_json, undefined);
    if (r.answered_at) o.answeredAt = r.answered_at as string;
    s.observed[r.hash as string] = o;
  }
  state.tickets = (db.prepare("SELECT fingerprint, hash, decision, at FROM ide_tickets ORDER BY id").all() as unknown as Ticket[]).map((t) => ({ fingerprint: t.fingerprint, hash: t.hash, decision: t.decision, at: t.at }));
  return state;
}

export function loadState(): LoadedState {
  try {
    return { state: withDb(readState) };
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    return { state: emptyState(), error: e instanceof NotReadyError ? m : `the database cannot be read (${m})` };
  }
}

// What is written for a row. Compared with what was read, so only rows that changed are written.
const serverCols = (fp: string, s: ServerState): unknown[] => [fp, s.name, s.client, s.noTofu ? 1 : 0, JSON.stringify(s.aliases ?? []), s.baseline?.hash ?? null, s.baseline?.acceptedAt ?? null, s.baseline?.how ?? null, JSON.stringify(s.history), text(s.lastProbe), text(s.lastGood), text(s.consent), text(s.trust), JSON.stringify(s.probeWarnedSessions)];
const versionCols = (fp: string, hash: string, o: Observed): unknown[] => [fp, hash, o.firstSeen, o.lastSeen, o.verdict ?? null, o.result ?? null, text(o.counts), text(o.top), o.runId ?? null, o.scannedAt ?? null, o.scanTriedAt ?? null, JSON.stringify(o.askedSessions), JSON.stringify(o.proceededSessions), JSON.stringify(o.autoApproved), o.dismissed, o.blocked ? 1 : 0, o.accepted ? 1 : 0, text(o.pending), o.answeredAt ?? null];

function signatures(state: DriftState): Map<string, string> {
  const m = new Map<string, string>();
  for (const [fp, s] of Object.entries(state.servers)) {
    m.set(`s\0${fp}`, JSON.stringify(serverCols(fp, s)));
    for (const [h, o] of Object.entries(s.observed)) m.set(`v\0${fp}\0${h}`, JSON.stringify(versionCols(fp, h, o)));
  }
  m.set("t", JSON.stringify(state.tickets));
  return m;
}

const SQL_SERVER = `INSERT INTO ide_servers (fingerprint, name, client, no_tofu, aliases_json, baseline_hash, baseline_at, baseline_how, history_json, last_probe_json, last_good_json, consent_json, trust_json, probe_warned_sessions_json, updated_at, server_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM servers WHERE fingerprint = ?))
  ON CONFLICT(fingerprint) DO UPDATE SET name = excluded.name, client = excluded.client, no_tofu = excluded.no_tofu, aliases_json = excluded.aliases_json, baseline_hash = excluded.baseline_hash, baseline_at = excluded.baseline_at, baseline_how = excluded.baseline_how,
    history_json = excluded.history_json, last_probe_json = excluded.last_probe_json, last_good_json = excluded.last_good_json, consent_json = excluded.consent_json, trust_json = excluded.trust_json,
    probe_warned_sessions_json = excluded.probe_warned_sessions_json, updated_at = excluded.updated_at, server_id = COALESCE(ide_servers.server_id, excluded.server_id)`;

// run_id points at the CLI's runs table; a run the CLI does not know (yet) is stored as none, never as a broken reference.
const SQL_VERSION = `INSERT INTO ide_versions (fingerprint, hash, first_seen, last_seen, verdict, result, counts_json, top_json, run_id, scanned_at, scan_tried_at, asked_sessions_json, proceeded_sessions_json, auto_approved_json, dismissed, blocked, accepted, pending_json, answered_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM runs WHERE id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(fingerprint, hash) DO UPDATE SET first_seen = excluded.first_seen, last_seen = excluded.last_seen, verdict = excluded.verdict, result = excluded.result, counts_json = excluded.counts_json, top_json = excluded.top_json,
    run_id = excluded.run_id, scanned_at = excluded.scanned_at, scan_tried_at = excluded.scan_tried_at, asked_sessions_json = excluded.asked_sessions_json, proceeded_sessions_json = excluded.proceeded_sessions_json,
    auto_approved_json = excluded.auto_approved_json, dismissed = excluded.dismissed, blocked = excluded.blocked, accepted = excluded.accepted, pending_json = excluded.pending_json, answered_at = excluded.answered_at`;

/** A snapshot saved before its version row existed waits in ide_kv; it moves into the version row when that is written. */
function attachSnapshot(db: DatabaseSync, fp: string, hash: string): void {
  db.prepare(
    `UPDATE ide_versions SET snapshot_json = COALESCE((SELECT value_json FROM ide_kv WHERE key = ?), (SELECT snapshot_json FROM ide_versions o WHERE o.hash = ? AND o.snapshot_json IS NOT NULL LIMIT 1))
     WHERE fingerprint = ? AND hash = ? AND snapshot_json IS NULL`,
  ).run(`snapshot:${hash}`, hash, fp, hash);
}

function writeState(db: DatabaseSync, state: DriftState, before: Map<string, string>): void {
  const after = signatures(state);
  const now = new Date().toISOString();
  const staged = new Set<string>();
  for (const [fp, s] of Object.entries(state.servers)) {
    if (after.get(`s\0${fp}`) !== before.get(`s\0${fp}`)) db.prepare(SQL_SERVER).run(...(serverCols(fp, s) as never[]), now, fp);
    for (const [h, o] of Object.entries(s.observed)) {
      if (after.get(`v\0${fp}\0${h}`) === before.get(`v\0${fp}\0${h}`)) continue;
      db.prepare(SQL_VERSION).run(...(versionCols(fp, h, o) as never[]));
      attachSnapshot(db, fp, h);
      staged.add(h);
    }
    if (after.get(`s\0${fp}`) !== before.get(`s\0${fp}`)) dropOldSnapshots(db, fp, s);
  }
  for (const h of staged) db.prepare("DELETE FROM ide_kv WHERE key = ?").run(`snapshot:${h}`);
  for (const key of before.keys()) {
    if (after.has(key)) continue;
    const [kind, fp, h] = key.split("\0");
    if (kind === "v") db.prepare("DELETE FROM ide_versions WHERE fingerprint = ? AND hash = ?").run(fp, h);
    else if (kind === "s") db.prepare("DELETE FROM ide_servers WHERE fingerprint = ?").run(fp); // its versions go with it (ON DELETE CASCADE)
  }
  if (after.get("t") !== before.get("t")) {
    db.exec("DELETE FROM ide_tickets");
    const add = db.prepare("INSERT INTO ide_tickets (fingerprint, hash, decision, at) VALUES (?, ?, ?, ?)");
    for (const t of state.tickets) add.run(t.fingerprint, t.hash, t.decision, t.at);
  }
  // A snapshot saved by a hook that never wrote its state is dropped after a minute.
  db.prepare("DELETE FROM ide_kv WHERE key LIKE 'snapshot:%' AND updated_at < ?").run(new Date(Date.now() - SNAPSHOT_GRACE_MS).toISOString());
}

/** Run `change` on the freshest state inside one write transaction, then save. Throws if the database cannot be used. */
export async function withState<T>(change: (s: DriftState) => T): Promise<T> {
  return inTransaction((db) => {
    const state = readState(db);
    const before = signatures(state);
    const out = change(state);
    prune(state);
    writeState(db, state, before);
    return out;
  });
}

const MAX_OBSERVED = 10;
const KEEP_SNAPSHOTS = 5;
const MAX_LIST = 20;

/** Keep the data small: the newest versions per server and short session lists. */
function prune(state: DriftState): void {
  state.tickets = state.tickets.slice(-20); // expiry is checked where tickets are made and used, with that caller's clock
  for (const s of Object.values(state.servers)) {
    const keep = new Set([s.baseline?.hash, ...s.history.map((h) => h.hash), s.lastGood?.hash]);
    const hashes = Object.keys(s.observed).sort((a, b) => s.observed[b].lastSeen.localeCompare(s.observed[a].lastSeen));
    for (const h of hashes.slice(MAX_OBSERVED)) if (!keep.has(h) && !s.observed[h].blocked) delete s.observed[h];
    for (const o of Object.values(s.observed)) {
      o.askedSessions = o.askedSessions.slice(-MAX_LIST);
      o.proceededSessions = o.proceededSessions.slice(-MAX_LIST);
      o.autoApproved = o.autoApproved.slice(-MAX_LIST);
      if (o.pending) o.pending = Object.fromEntries(Object.entries(o.pending).sort((a, b) => a[1].localeCompare(b[1])).slice(-MAX_LIST));
    }
    s.probeWarnedSessions = s.probeWarnedSessions.slice(-MAX_LIST);
  }
}

export const TICKET_MS = 2 * 60_000;

const HASH = /^[0-9a-f]{64}$/;

/** Keeps a snapshot for the baseline, each history entry, the last good read, and the newest few versions. */
function dropOldSnapshots(db: DatabaseSync, fp: string, s: ServerState): void {
  const keep = new Set<string>();
  if (s.baseline) keep.add(s.baseline.hash);
  for (const h of s.history) keep.add(h.hash);
  if (s.lastGood) keep.add(s.lastGood.hash);
  Object.keys(s.observed).sort((a, b) => s.observed[b].lastSeen.localeCompare(s.observed[a].lastSeen)).slice(0, KEEP_SNAPSHOTS).forEach((h) => keep.add(h));
  for (const h of Object.keys(s.observed)) if (!keep.has(h)) db.prepare("UPDATE ide_versions SET snapshot_json = NULL WHERE fingerprint = ? AND hash = ? AND snapshot_json IS NOT NULL").run(fp, h);
}

/** Saves the tool list under its hash. With a version row already there it goes into the row; else it waits in ide_kv. */
export function saveSnapshot(hash: string, snap: Snapshot): void {
  if (!HASH.test(hash)) throw new Error("bad hash");
  const body = JSON.stringify(snap);
  inTransaction((db) => {
    db.prepare("UPDATE ide_versions SET snapshot_json = ? WHERE hash = ? AND snapshot_json IS NULL").run(body, hash);
    const have = db.prepare("SELECT 1 AS x FROM ide_versions WHERE hash = ?").get(hash) ?? db.prepare("SELECT 1 AS x FROM ide_kv WHERE key = ?").get(`snapshot:${hash}`);
    if (!have) db.prepare("INSERT INTO ide_kv (key, value_json, updated_at) VALUES (?, ?, ?)").run(`snapshot:${hash}`, body, new Date().toISOString());
  });
}

export function loadSnapshot(hash: string | undefined): Snapshot | undefined {
  if (!hash || !HASH.test(hash)) return undefined;
  try {
    return withDb((db) => {
      const row = (db.prepare("SELECT snapshot_json AS v FROM ide_versions WHERE hash = ? AND snapshot_json IS NOT NULL LIMIT 1").get(hash) ?? db.prepare("SELECT value_json AS v FROM ide_kv WHERE key = ?").get(`snapshot:${hash}`)) as { v: string } | undefined;
      const raw = row ? (JSON.parse(row.v) as Snapshot) : undefined;
      return raw && Array.isArray(raw.tools) ? raw : undefined;
    });
  } catch {
    return undefined;
  }
}

/** A snapshot this young may belong to a hook that saved it and has not written its state yet. */
const SNAPSHOT_GRACE_MS = 60_000;
