import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyDecision } from "./decisions";
import { observe, recordProbe, startState } from "./machine";
import { makeHome, type TestHome } from "./dbkit.testkit";
import { loadState, withState } from "./state";

const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
let h: TestHome;
beforeEach(() => void (h = makeHome()));
afterEach(() => h.cleanup());

async function seed(lastProbe: string): Promise<void> {
  await withState((st) => {
    let s = startState("notes", "cursor", false);
    s.baseline = { hash: H1, acceptedAt: "2026-12-01T00:00:00.000Z", how: "person" };
    s = recordProbe(s, "2026-12-14T10:00:00.000Z", { ok: true, hash: lastProbe });
    s = observe(s, { now: "2026-12-14T10:00:00.000Z", session: "a", version: { key: H2, real: true } }).state;
    st.servers.fp = s;
  });
}

describe("applyDecision", () => {
  it("records a decision about the version the server serves now", async () => {
    await seed(H2);
    expect(await applyDecision("fp", H2, "accept", new Date())).toMatchObject({ ok: true });
    expect(loadState().state.servers.fp.baseline?.hash).toBe(H2);
  });
  it("refuses, and records nothing, when the last read is a different version from the one asked about", async () => {
    await seed(H1);
    const r = await applyDecision("fp", H2, "accept", new Date());
    expect(r.ok).toBe(false);
    expect(r.message).toContain("changed after the question");
    expect(loadState().state.servers.fp.baseline?.hash).toBe(H1);
  });
  it("refuses an unknown server or version", async () => {
    await seed(H2);
    expect((await applyDecision("other", H2, "accept", new Date())).ok).toBe(false);
    expect((await applyDecision("fp", "3".repeat(64), "accept", new Date())).ok).toBe(false);
  });
  it("unblock lifts a block", async () => {
    await seed(H2);
    await applyDecision("fp", H2, "block", new Date());
    expect(loadState().state.servers.fp.observed[H2].blocked).toBe(true);
    await applyDecision("fp", H2, "unblock", new Date());
    expect(loadState().state.servers.fp.observed[H2].blocked).toBeFalsy();
  });
});
