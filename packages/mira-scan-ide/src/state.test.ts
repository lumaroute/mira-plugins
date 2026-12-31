import * as path from "path";
import { spawn } from "child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeHome, peek, type TestHome } from "./dbkit.testkit";
import { startState } from "./machine";
import { loadSnapshot, loadState, saveSnapshot, withState } from "./state";
import { hashSnapshot, toSnapshot } from "./snapshot";

let h: TestHome;
beforeEach(() => void (h = makeHome()));
afterEach(() => h.cleanup());

const incrementer = (n: number): string => `
  const { withState } = require(${JSON.stringify(path.resolve(__dirname, "../dist/state.js"))});
  (async () => {
    for (let i = 0; i < ${n}; i++) await withState((s) => { const c = s.servers.counter ??= { name: 'counter', client: 'c', history: [], observed: {}, probeWarnedSessions: [], aliases: [] }; c.aliases.push(process.argv[1] + ':' + i); });
  })().catch((e) => { console.error(e.message); process.exit(1); });`;

describe("withState", () => {
  it("starts empty, saves, and reads back", async () => {
    expect(loadState().state.servers).toEqual({});
    await withState((s) => void (s.servers.a = startState("a", "cursor", false)));
    expect(loadState().state.servers.a.name).toBe("a");
  });
  it("serialises many writers: no update is lost", async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => withState((s) => void (s.servers[`s${i}`] = startState(`s${i}`, "cursor", false)))));
    expect(Object.keys(loadState().state.servers)).toHaveLength(25);
  });
  it("is atomic across two processes: 2 x 50 increments are all there", async () => {
    const run = (tag: string): Promise<string> =>
      new Promise((resolve) => {
        let err = "";
        const c = spawn(process.execPath, ["-e", incrementer(50), tag], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HOME: h.home, USERPROFILE: h.home } });
        c.stderr.on("data", (d) => (err += d));
        c.on("close", () => resolve(err));
      });
    const errs = await Promise.all([run("a"), run("b")]);
    expect(errs.join("").replace(/\(node:\d+\)[^\n]*\n?/g, "")).toBe("");
    expect(loadState().state.servers.counter.aliases).toHaveLength(100);
  }, 60_000);
  it("rolls back and releases the lock when the change throws", async () => {
    await expect(withState((s) => { s.servers.x = startState("x", "c", false); throw new Error("boom"); })).rejects.toThrow("boom");
    expect(loadState().state.servers.x).toBeUndefined();
    await expect(withState(() => 2)).resolves.toBe(2);
  });
  it("drops old versions and keeps the ticket list short", async () => {
    await withState((s) => {
      for (let i = 0; i < 30; i++) s.tickets.push({ fingerprint: "f", hash: "a".repeat(64), decision: "accept", at: "2020-01-01T00:00:00.000Z" });
      const st = (s.servers.a = startState("a", "cursor", false));
      for (let i = 0; i < 15; i++) st.observed[String(i).padStart(64, "0")] = { firstSeen: "x", lastSeen: `2026-01-${String(i + 10).padStart(2, "0")}`, askedSessions: [], proceededSessions: [], autoApproved: [], dismissed: 0 };
    });
    const { state } = loadState();
    expect(state.tickets).toHaveLength(20);
    expect(Object.keys(state.servers.a.observed)).toHaveLength(10);
  });
  it("round-trips every field of ServerState, Observed and Ticket", async () => {
    const full = {
      name: "n", client: "kiro", noTofu: true, aliases: ["x"], baseline: { hash: "b".repeat(64), acceptedAt: "t1", how: "person" as const }, history: [{ hash: "c".repeat(64), acceptedAt: "t0", how: "first-use-clean" as const }],
      observed: {
        [("b".repeat(64))]: {
          firstSeen: "f", lastSeen: "l", verdict: "review" as const, result: "CHECK", counts: { critical: 1, warning: 2, info: 3 }, top: ["R: m"], scannedAt: "s", scanTriedAt: "st",
          askedSessions: ["a"], proceededSessions: ["p"], autoApproved: ["z"], dismissed: 2, blocked: true, accepted: true, pending: { s1: "t" }, answeredAt: "ans",
        },
      },
      lastProbe: { at: "p", ok: false, error: "e" }, lastGood: { at: "g", hash: "d".repeat(64) },
      consent: { startStdio: true, at: "c", origins: [{ scope: "user", file: "/f", entry: "e" }] }, trust: [{ scope: "project", file: "/f", entry: "e", raw: "r", at: "t" }], probeWarnedSessions: ["w"],
    };
    await withState((s) => {
      s.servers.fp1 = structuredClone(full);
      s.tickets.push({ fingerprint: "fp1", hash: "b".repeat(64), decision: "block", at: "tt" });
    });
    const { state } = loadState();
    expect(state.servers.fp1).toEqual(full);
    expect(state.tickets).toEqual([{ fingerprint: "fp1", hash: "b".repeat(64), decision: "block", at: "tt" }]);
  });
  it("rows survive in the file for a second reader", async () => {
    await withState((s) => void (s.servers.a = startState("a", "cursor", false)));
    const db = peek(h.home);
    expect((db.prepare("SELECT name, client FROM ide_servers WHERE fingerprint = 'a'").get() as { name: string }).name).toBe("a");
    db.close();
  });
});

describe("snapshots", () => {
  it("round-trips, refuses odd hashes, lives with its version, and is dropped when no longer kept", async () => {
    const snap = toSnapshot("hi", [{ name: "t", description: "d" }]);
    const hash = hashSnapshot(snap);
    saveSnapshot(hash, snap); // no version row yet: it waits
    expect(loadSnapshot(hash)).toEqual(snap);
    expect(() => saveSnapshot("../evil", snap)).toThrow();
    expect(loadSnapshot("../../etc/passwd")).toBeUndefined();
    await withState((s) => {
      const st = (s.servers.a = startState("a", "cursor", false));
      st.baseline = { hash, acceptedAt: "x", how: "person" };
      st.observed[hash] = { firstSeen: "x", lastSeen: "x", askedSessions: [], proceededSessions: [], autoApproved: [], dismissed: 0 };
    });
    const db = peek(h.home);
    expect((db.prepare("SELECT snapshot_json FROM ide_versions WHERE hash = ?").get(hash) as { snapshot_json: string }).snapshot_json).toContain('"hi"');
    expect(db.prepare("SELECT 1 FROM ide_kv WHERE key LIKE 'snapshot:%'").get()).toBeUndefined(); // moved, not copied
    db.close();
    expect(loadSnapshot(hash)).toEqual(snap);
  });
  it("an old unreferenced snapshot is removed on the next write", async () => {
    const snap = toSnapshot("x", []);
    const hash = hashSnapshot(snap);
    saveSnapshot(hash, snap);
    const db = peek(h.home);
    db.prepare("UPDATE ide_kv SET updated_at = '2000-01-01T00:00:00.000Z'").run();
    db.close();
    await withState(() => 0);
    expect(loadSnapshot(hash)).toBeUndefined();
  });
  it("a snapshot that is not a snapshot reads as missing", () => {
    const db = peek(h.home);
    db.prepare("INSERT INTO ide_kv (key, value_json, updated_at) VALUES (?, '[1,2]', 'x')").run(`snapshot:${"b".repeat(64)}`);
    db.close();
    expect(loadSnapshot("b".repeat(64))).toBeUndefined();
  });
});
