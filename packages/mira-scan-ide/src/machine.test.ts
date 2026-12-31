// The truth table of when to warn. Every row is a test, with a fake clock.
import { describe, expect, it } from "vitest";
import { afterCall, decide, observe, recordProbe, recordScan, rollback, startState, tofu, unblock, type ObserveInput } from "./machine";
import type { ServerState } from "./state";

const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const H3 = "3".repeat(64);
let t = 0;
const clock = (): string => new Date(Date.UTC(2026, 11, 14, 10, 0, t++)).toISOString();

const fresh = (): ServerState => startState("notes", "cursor", false);
const withBaseline = (hash = H1): ServerState => ({ ...fresh(), baseline: { hash, acceptedAt: "2026-12-01T00:00:00.000Z", how: "person" } });
const input = (key: string, session: string, over: Partial<ObserveInput> = {}): ObserveInput => ({ now: clock(), session, version: { key, real: true }, ...over });
const see = (s: ServerState, key: string, session: string, over: Partial<ObserveInput> = {}) => observe(s, input(key, session, over));

describe("purity", () => {
  it("never changes the state it is given", () => {
    const s = withBaseline();
    const frozen = JSON.stringify(s);
    see(s, H2, "a");
    afterCall(s, clock(), "a", false);
    decide(s, H2, true, "accept", clock());
    expect(JSON.stringify(s)).toBe(frozen);
  });
});

describe("the accepted version", () => {
  it("is silent while the tool list matches", () => {
    const { outcome } = see(withBaseline(), H1, "a");
    expect(outcome).toMatchObject({ action: "none", kind: "silent" });
  });
});

describe("a version that differs from the baseline", () => {
  it("asks the first time", () => {
    const { outcome, state } = see(withBaseline(), H2, "a", { verdict: "allow" });
    expect(outcome).toMatchObject({ action: "ask", kind: "drift", warning: 1 });
    expect(Object.keys(state.observed[H2].pending ?? {})).toEqual(["a"]);
  });
  it("asks again in the same session while the person has not gone ahead", () => {
    let s = see(withBaseline(), H2, "a").state;
    expect(see(s, H2, "a").outcome.action).toBe("ask");
    s = see(s, H2, "a").state;
    expect(see(s, H2, "a").outcome.action).toBe("ask");
  });
  it("is silent for the rest of the session once the person went ahead", () => {
    let s = see(withBaseline(), H2, "a").state;
    s = afterCall(s, clock(), "a", false);
    expect(see(s, H2, "a").outcome).toMatchObject({ action: "none" });
    expect(s.observed[H2].dismissed).toBe(1);
  });
  it("reminds once in a later session, then goes quiet", () => {
    let s = see(withBaseline(), H2, "a").state;
    s = afterCall(s, clock(), "a", false);
    const second = see(s, H2, "b");
    expect(second.outcome).toMatchObject({ action: "ask", warning: 2 });
    s = afterCall(second.state, clock(), "b", false);
    expect(s.observed[H2].dismissed).toBe(2);
    expect(see(s, H2, "c").outcome.action).toBe("none");
    expect(see(s, H2, "d").outcome.action).toBe("none");
  });
  it("starts again at warning 1 for a third version", () => {
    let s = see(withBaseline(), H2, "a").state;
    s = afterCall(s, clock(), "a", false);
    s = afterCall(see(s, H2, "b").state, clock(), "b", false);
    expect(see(s, H3, "c").outcome).toMatchObject({ action: "ask", warning: 1 });
  });
  it("never goes quiet while the scan says PROBLEMS FOUND: asks once per session, every session", () => {
    let s = withBaseline();
    for (const session of ["a", "b", "c", "d", "e"]) {
      const r = see(s, H2, session, { verdict: "block" });
      expect(r.outcome).toMatchObject({ action: "ask", problems: true });
      s = afterCall(r.state, clock(), session, false);
      expect(see(s, H2, session, { verdict: "block" }).outcome.action).toBe("none"); // not again in the same session
    }
  });
  it("a later scan result that finds problems wakes up a version that had gone quiet", () => {
    let s = see(withBaseline(), H2, "a").state;
    s = afterCall(s, clock(), "a", false);
    s = afterCall(see(s, H2, "b").state, clock(), "b", false);
    expect(see(s, H2, "c").outcome.action).toBe("none");
    s = recordScan(s, H2, clock(), { verdict: "block", result: "PROBLEMS FOUND" });
    expect(see(s, H2, "c").outcome.action).toBe("ask");
  });
  it("in bypass mode the IDE approved without a person: recorded as auto-approved, not as a dismissal", () => {
    let s = see(withBaseline(), H2, "a").state;
    s = afterCall(s, clock(), "a", true);
    expect(s.observed[H2]).toMatchObject({ dismissed: 0, autoApproved: ["a"] });
    expect(see(s, H2, "a").outcome.action).toBe("none");
    expect(see(s, H2, "b").outcome).toMatchObject({ action: "ask", warning: 1 });
  });
  it("accept makes it the baseline, keeps the old one for rollback, and is silent after", () => {
    const s = decide(withBaseline(), H2, true, "accept", clock());
    expect(s.baseline).toMatchObject({ hash: H2, how: "person" });
    expect(s.history.map((h) => h.hash)).toEqual([H1]);
    expect(see(s, H2, "z").outcome.action).toBe("none");
    expect(see(s, H1, "z").outcome).toMatchObject({ action: "ask", kind: "drift" }); // the old one is now the drift
    const back = rollback(s)!;
    expect(back.baseline?.hash).toBe(H1);
    expect(rollback(back)).toBeUndefined();
  });
  it("keeps at most five earlier baselines", () => {
    let s = withBaseline("0".repeat(64));
    for (let i = 1; i <= 8; i++) s = decide(s, String(i).repeat(64), true, "accept", clock());
    expect(s.history).toHaveLength(5);
    expect(s.history[0].hash).toBe("7".repeat(64));
  });
  it("block denies every call, in every session, until unblocked", () => {
    let s = decide(withBaseline(), H2, true, "block", clock());
    for (const session of ["a", "b"]) expect(see(s, H2, session).outcome).toMatchObject({ action: "deny", kind: "blocked" });
    s = unblock(s, H2);
    expect(see(s, H2, "a").outcome.action).toBe("ask");
  });
  it("blocking the baseline version itself still denies", () => {
    const s = decide(withBaseline(), H1, true, "block", clock());
    expect(see(s, H1, "a").outcome.action).toBe("deny");
  });
  it("dismiss counts as one dismissal and ends this session's asking", () => {
    let s = see(withBaseline(), H2, "a").state;
    s = decide(s, H2, true, "dismiss", clock());
    expect(s.observed[H2].dismissed).toBe(1);
    expect(see(s, H2, "a").outcome.action).toBe("none");
    expect(see(s, H2, "b").outcome).toMatchObject({ action: "ask", warning: 2 });
  });
  it("an answer given in the same session is not counted twice when the tool then runs", () => {
    let s = see(withBaseline(), H2, "a").state;
    s = decide(s, H2, true, "dismiss", clock());
    s = afterCall(s, clock(), "a", false);
    expect(s.observed[H2].dismissed).toBe(1);
  });
  it("a declined question: cancelled, nothing answered, so the next call asks again", () => {
    const s = see(withBaseline(), H2, "a").state;
    expect(see(s, H2, "a").outcome.action).toBe("ask");
  });
});

describe("two sessions on one version at once (two IDE windows)", () => {
  it("each session's own after-call is remembered, and one does not overwrite the other", () => {
    let s = see(withBaseline(), H2, "a").state;
    s = see(s, H2, "b").state;
    s = afterCall(s, clock(), "a", false);
    expect(see(s, H2, "a").outcome.action).toBe("none");
    expect(see(s, H2, "b").outcome.action).toBe("ask"); // b has not gone ahead
    s = afterCall(s, clock(), "b", false);
    expect(see(s, H2, "b").outcome.action).toBe("none");
    expect(s.observed[H2].dismissed).toBe(2);
  });
});

describe("blocking and accepting", () => {
  it("accept lifts a block on that version", () => {
    let s = decide(withBaseline(), H2, true, "block", clock());
    s = decide(s, H2, true, "accept", clock());
    expect(s.observed[H2].blocked).toBe(false);
    expect(see(s, H2, "a").outcome.action).toBe("none");
  });
});

describe("guided mode", () => {
  it("stops the first call instead of asking, and stops again until the person answers", () => {
    let r = see(withBaseline(), H2, "a", { guided: true });
    expect(r.outcome).toMatchObject({ action: "deny", kind: "drift", guided: true });
    r = see(r.state, H2, "a", { guided: true });
    expect(r.outcome.action).toBe("deny");
  });
  it("lets the session through after the person answers dismiss", () => {
    let s = see(withBaseline(), H2, "a", { guided: true }).state;
    s = decide(s, H2, true, "dismiss", clock());
    expect(see(s, H2, "a", { guided: true }).outcome.action).toBe("none");
  });
  it("accept ends it for good, block denies for good", () => {
    const s = see(withBaseline(), H2, "a", { guided: true }).state;
    expect(see(decide(s, H2, true, "accept", clock()), H2, "b", { guided: true }).outcome.action).toBe("none");
    expect(see(decide(s, H2, true, "block", clock()), H2, "b", { guided: true }).outcome.action).toBe("deny");
  });
  it("does not stop a version it cannot name (no tool list was read)", () => {
    const r = observe(withBaseline(), { now: clock(), session: "a", version: { key: "scan:x", real: false }, verdict: "block", guided: true });
    expect(r.outcome.action).toBe("ask");
  });
});

describe("no baseline yet", () => {
  it("a clean first scan sets a provisional baseline and stays silent", () => {
    const r = see(fresh(), H1, "a", { verdict: "allow" });
    expect(r.outcome).toMatchObject({ action: "none", kind: "first-use" });
    expect(r.state.baseline).toMatchObject({ hash: H1, how: "first-use-clean" });
  });
  it("CHECK or PROBLEMS FOUND sets no baseline and asks", () => {
    for (const verdict of ["review", "block"] as const) {
      const r = see(fresh(), H1, "a", { verdict });
      expect(r.state.baseline).toBeUndefined();
      expect(r.outcome).toMatchObject({ action: "ask", kind: "no-baseline" });
    }
  });
  it("no scan result at all asks, with two warnings then quiet (a scan may be unavailable)", () => {
    let s = see(fresh(), H1, "a").state;
    s = afterCall(s, clock(), "a", false);
    s = afterCall(see(s, H1, "b").state, clock(), "b", false);
    expect(see(s, H1, "c").outcome.action).toBe("none");
  });
  it("a server that changed its command or URL under a known name is never trusted on first use", () => {
    const r = see(startState("notes", "cursor", true), H1, "a", { verdict: "allow" });
    expect(r.state.baseline).toBeUndefined();
    expect(r.outcome).toMatchObject({ action: "ask", kind: "fingerprint-changed" });
    expect(tofu(startState("notes", "cursor", true), H1, clock()).baseline).toBeUndefined();
    const accepted = decide(r.state, H1, true, "accept", clock());
    expect(accepted.noTofu).toBeUndefined();
    expect(see(accepted, H1, "b").outcome.action).toBe("none");
  });
  it("tofu sets a baseline only for a clean scan of that version", () => {
    const s = recordScan(fresh(), H1, clock(), { verdict: "allow", result: "NOTHING FOUND" });
    expect(tofu(s, H1, clock()).baseline?.how).toBe("first-use-clean");
    expect(tofu(recordScan(fresh(), H1, clock(), { verdict: "block", result: "PROBLEMS FOUND" }), H1, clock()).baseline).toBeUndefined();
    expect(tofu(recordScan(withBaseline(), H2, clock(), { verdict: "allow", result: "x" }), H2, clock()).baseline?.hash).toBe(H1);
  });
});

describe("the tool list could not be read (a stand-in version)", () => {
  const stand = (s: ServerState, session: string, verdict?: "allow" | "review" | "block") => observe(s, { now: clock(), session, version: { key: "scan:run1", real: false }, verdict });
  it("a clean last scan stays silent", () => expect(stand(fresh(), "a", "allow").outcome.action).toBe("none"));
  it("no scan at all asks once per session, in every session", () => {
    let s = fresh();
    for (const session of ["a", "b", "c", "d"]) {
      const r = stand(s, session);
      expect(r.outcome).toMatchObject({ action: "ask", kind: "unscanned" });
      s = afterCall(r.state, clock(), session, false);
    }
  });
  it("a CHECK result asks twice and goes quiet", () => {
    let s = fresh();
    const seen: string[] = [];
    for (const session of ["a", "b", "c", "d"]) {
      const r = stand(s, session, "review");
      seen.push(r.outcome.action);
      s = afterCall(r.state, clock(), session, false);
    }
    expect(seen).toEqual(["ask", "ask", "none", "none"]);
  });
  it("accepting a stand-in version silences it until the next scan", () => {
    const r = stand(fresh(), "a", "block");
    const s = decide(r.state, "scan:run1", false, "accept", clock());
    expect(s.baseline).toBeUndefined();
    expect(stand(s, "b", "block").outcome.action).toBe("none");
  });
});

describe("probe records", () => {
  it("remembers the last good read when a later one fails", () => {
    let s = recordProbe(fresh(), "2026-12-14T10:00:00.000Z", { ok: true, hash: H1 });
    s = recordProbe(s, "2026-12-14T11:00:00.000Z", { ok: false, error: "down" });
    expect(s.lastProbe).toMatchObject({ ok: false });
    expect(s.lastGood).toEqual({ at: "2026-12-14T10:00:00.000Z", hash: H1 });
  });
});
