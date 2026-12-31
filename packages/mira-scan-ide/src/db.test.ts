import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dbPath, ensureDatabase, isReady, linkServer, NEEDED_MIGRATION, NOT_READY, NotReadyError, openReady, withDb } from "./db";
import { createDatabase, makeHome, peek, type TestHome } from "./dbkit.testkit";
import { discoverClients } from "./discover";
import { startFake, tool, type Fake } from "./fake-mcp.testkit";
import { scanAndRecord } from "./guard";
import { loadStore, recordResult } from "./results";
import type { RunCli } from "./run";
import { loadState, saveSnapshot, withState } from "./state";
import { hashSnapshot, toSnapshot } from "./snapshot";

let h: TestHome;
afterEach(() => h?.cleanup());

describe("the schema check", () => {
  it("a missing database is not ready, and opening it does not create the file", () => {
    h = makeHome({ database: false });
    expect(() => openReady()).toThrow(NotReadyError);
    expect(isReady()).toBe(false);
    expect(fs.existsSync(dbPath())).toBe(false);
  });
  it("a database without migration 0022 is not ready, and is left as it was", () => {
    h = makeHome({ upTo: "0021_mira_rule_codes.sql" });
    const before = fs.statSync(h.db).size;
    expect(() => openReady()).toThrow(NotReadyError);
    const db = peek(h.home);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'ide_servers'").get()).toBeUndefined();
    db.close();
    expect(fs.statSync(h.db).size).toBe(before);
  });
  it("a file with no _migrations table is not ready", () => {
    h = makeHome({ database: false });
    fs.mkdirSync(path.dirname(h.db), { recursive: true });
    const db = new DatabaseSync(h.db);
    db.exec("CREATE TABLE x (a)");
    db.close();
    expect(() => openReady()).toThrow(NotReadyError);
  });
  it("a ready database opens with WAL, foreign keys on and a busy timeout", () => {
    h = makeHome();
    withDb((db) => {
      expect(db.prepare("SELECT 1 AS x FROM _migrations WHERE name = ?").get(NEEDED_MIGRATION)).toBeDefined();
      expect((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
      expect((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
      expect((db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(5000);
    });
  });
});

describe("not ready is a handled state", () => {
  beforeEach(() => void (h = makeHome({ database: false })));
  it("readers get an error value, writers a NotReadyError, and nothing is created", async () => {
    expect(loadState().error).toBe(NOT_READY);
    expect(loadStore().error).toBe(NOT_READY);
    await expect(withState(() => 1)).rejects.toThrow(NotReadyError);
    expect(() => saveSnapshot("a".repeat(64), toSnapshot(undefined, []))).toThrow(NotReadyError);
    expect(() => recordResult({ client: "c", name: "n", fingerprint: "f", result: "CHECK", scannedAt: "x", top: [] })).toThrow(NotReadyError);
    expect(() => linkServer("n", { client: "c", scope: "user", fingerprint: "f" })).not.toThrow();
    expect(fs.existsSync(h.db)).toBe(false);
  });
  it("the message is one plain sentence naming the command", () => {
    expect(NOT_READY).toContain("mira-scan server list");
    expect(NOT_READY.split("\n")).toHaveLength(1);
  });
  it("ensureDatabase runs `server list` once, and is ready when that made the database", async () => {
    const calls: string[][] = [];
    const run: RunCli = async (args) => (calls.push(args), createDatabase(h.home), { exitCode: 0, stdout: "", stderr: "" });
    expect(await ensureDatabase(run)).toEqual({ ok: true });
    expect(calls).toEqual([["server", "list"]]);
    expect(await ensureDatabase(run)).toEqual({ ok: true });
    expect(calls).toHaveLength(1); // already ready: the CLI is not started again
  });
  it("ensureDatabase upgrades an old database through the CLI", async () => {
    h.cleanup();
    h = makeHome({ upTo: "0021_mira_rule_codes.sql" });
    const run: RunCli = async () => (fs.copyFileSync(createDatabase(path.join(h.home, "tpl")), h.db), { exitCode: 0, stdout: "", stderr: "" });
    expect(await ensureDatabase(run)).toEqual({ ok: true });
  });
  it("ensureDatabase reports the sentence when the CLI cannot help", async () => {
    const run: RunCli = async () => ({ exitCode: 127, stdout: "", stderr: "no such command" });
    expect(await ensureDatabase(run)).toEqual({ ok: false, message: NOT_READY });
    const boom: RunCli = async () => { throw new Error("spawn failed"); };
    expect(await ensureDatabase(boom)).toEqual({ ok: false, message: NOT_READY });
  });
});

describe("the plugin and the CLI's tables", () => {
  it("never creates or alters a table that is not ide_*", async () => {
    h = makeHome();
    const shape = (): string => {
      const db = peek(h.home);
      const rows = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'ide\\_%' ESCAPE '\\' AND tbl_name NOT LIKE 'ide\\_%' ESCAPE '\\' ORDER BY type, name").all();
      db.close();
      return JSON.stringify(rows);
    };
    const before = shape();
    const snap = toSnapshot("i", [{ name: "t" }]);
    saveSnapshot(hashSnapshot(snap), snap);
    await withState((s) => void (s.servers.f = { name: "n", client: "cursor", history: [], observed: {}, probeWarnedSessions: [] }));
    recordResult({ client: "cursor", name: "n", fingerprint: "f", result: "CHECK", scannedAt: "x", top: [] });
    linkServer("n", { client: "cursor", scope: "user", fingerprint: "f" });
    expect(shape()).toBe(before);
  });
});

describe("rows survive a second process", () => {
  it("a separate node process reads what this one wrote", async () => {
    h = makeHome();
    await withState((s) => void (s.servers.f = { name: "kept", client: "cursor", history: [], observed: {}, probeWarnedSessions: [] }));
    recordResult({ client: "cursor", name: "kept", fingerprint: "f", result: "CHECK", scannedAt: "x", top: ["R: m"] });
    const script = `const s = require(${JSON.stringify(path.resolve(__dirname, "../dist/state.js"))}); const r = require(${JSON.stringify(path.resolve(__dirname, "../dist/results.js"))}); console.log(JSON.stringify([s.loadState().state.servers.f.name, r.loadStore().store.results.f.top]));`;
    const out = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, HOME: h.home, USERPROFILE: h.home }, encoding: "utf8" });
    expect(JSON.parse(out.stdout)).toEqual(["kept", ["R: m"]]);
  });
});

describe("linking to the CLI's own server row", () => {
  let fake: Fake;
  beforeEach(async () => {
    h = makeHome();
    fake = await startFake({ tools: [tool("list", "List things")] });
  });
  afterEach(() => fake.close());

  const RUN = "614cb2f4-a13d-47d3-bc84-c62e30793716";
  const scanJson = JSON.stringify({ schemaVersion: 1, status: "completed", runId: RUN, verdict: "allow", result: "NOTHING FOUND", counts: { critical: 0, warning: 0, info: 0 }, findings: [] });
  /** A stand-in mira-scan that does what the real one does to the database: `server apply` adds the servers row, `scan` adds a run. */
  const standIn: RunCli = async (args) => {
    const db = new DatabaseSync(h.db);
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
    const now = new Date().toISOString();
    if (args[0] === "server" && args[1] === "apply") db.prepare("INSERT OR IGNORE INTO servers (id, name, source_path, created_at, updated_at) VALUES ('srv-1', 'notes (Cursor)', ?, ?, ?)").run(args[2], now, now);
    if (args[0] === "scan") db.prepare("INSERT INTO runs (id, server_id, started_at, status) VALUES (?, 'srv-1', ?, 'completed')").run(RUN, now);
    db.close();
    return { exitCode: 0, stdout: args[0] === "scan" ? scanJson : "ok", stderr: "" };
  };

  it("after a registration the servers row is the plugin's, ide_servers points at it, and the run id is kept", async () => {
    fs.mkdirSync(path.join(h.home, ".cursor"), { recursive: true });
    fs.writeFileSync(path.join(h.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { notes: { url: fake.url } } }));
    const server = discoverClients({ home: h.home, cwd: h.home, platform: process.platform, env: {} }, ["cursor"]).servers[0];
    const out = await scanAndRecord(server, { ctx: { home: h.home, cwd: h.home, platform: process.platform, env: {}, trustProject: false }, runCommands: false, run: standIn });
    expect(out.status).toBe("scanned");

    const db = peek(h.home);
    expect(db.prepare("SELECT id, name, origin, client, scope, fingerprint FROM servers").all()).toEqual([{ id: "srv-1", name: "notes (Cursor)", origin: "plugin", client: "cursor", scope: "user", fingerprint: server.fingerprint }]);
    expect((db.prepare("SELECT server_id FROM ide_servers WHERE fingerprint = ?").get(server.fingerprint) as { server_id: string }).server_id).toBe("srv-1");
    const v = db.prepare("SELECT run_id, verdict FROM ide_versions").all() as Array<{ run_id: string; verdict: string }>;
    expect(v).toEqual([{ run_id: RUN, verdict: "allow" }]);
    db.close();
    expect(Object.values(loadState().state.servers[server.fingerprint].observed)[0].runId).toBe(RUN);
  });

  it("a servers row the CLI made for something else is left alone, and a run the CLI does not know is stored as none", async () => {
    const db = new DatabaseSync(h.db);
    db.prepare("INSERT INTO servers (id, name, source_path, created_at, updated_at) VALUES ('cli-1', 'by-hand', 'x', 'x', 'x')").run();
    db.close();
    linkServer("no-such-name", { client: "cursor", scope: "user", fingerprint: "fp" });
    await withState((s) => {
      s.servers.fp = { name: "n", client: "cursor", history: [], observed: { [("a".repeat(64))]: { firstSeen: "x", lastSeen: "x", askedSessions: [], proceededSessions: [], autoApproved: [], dismissed: 0, runId: "unknown-run" } }, probeWarnedSessions: [] };
    });
    const peekDb = peek(h.home);
    expect(peekDb.prepare("SELECT origin, client, fingerprint FROM servers WHERE id = 'cli-1'").get()).toEqual({ origin: "cli", client: null, fingerprint: null });
    expect((peekDb.prepare("SELECT run_id FROM ide_versions").get() as { run_id: string | null }).run_id).toBeNull();
    peekDb.close();
  });
});
