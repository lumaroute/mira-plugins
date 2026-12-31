import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, format, matchServers, type Policy } from "./hook";
import { makeHome } from "./dbkit.testkit";
import { emptyStore, recordResult, type ResultRecord, type Store, verdictOf } from "./results";
import { fingerprintOf } from "./discover";
import type { ClientId, ClientServer, ServerSpec } from "./types";

const spec = (over: Partial<ServerSpec> = {}): ServerSpec => ({ transport: "stdio", command: "node", args: ["s.js"], envKeys: [], headerKeys: [], autoApprove: false, disabled: false, ...over });
const server = (client: ClientId, name: string, over: Partial<ServerSpec> = {}): ClientServer => {
  const sp = spec(over);
  return { client, scope: "user", file: "/x", name, spec: sp, fingerprint: fingerprintOf(sp), entryPath: ["mcpServers", name], format: "json" };
};
const rec = (s: ClientServer, over: Partial<ResultRecord> = {}): ResultRecord => ({
  client: s.client, name: s.name, fingerprint: s.fingerprint, verdict: "block", result: "PROBLEMS FOUND", counts: { critical: 1, warning: 2, info: 0 },
  scannedAt: "2026-12-12T10:00:00.000Z", top: ["MIRA-EXEC-103: Call to subprocess.run()"], ...over,
});
const storeWith = (...r: ResultRecord[]): Store => ({ ...emptyStore(), results: Object.fromEntries(r.map((x) => [x.fingerprint, x])) });

describe("which server is a call for", () => {
  it("Claude Code: mcp__<server>__<tool>, with the server name normalised the way Claude does", () => {
    const list = [server("claude-code", "my.server"), server("claude-code", "other")];
    expect(matchServers("claude-code", { tool_name: "mcp__my_server__run" }, list)?.matches.map((s) => s.name)).toEqual(["my.server"]);
    expect(matchServers("claude-code", { tool_name: "Bash" }, list)).toBeUndefined();
  });
  it("Cursor: mcp_server_name", () => {
    const list = [server("cursor", "a"), server("cursor", "b")];
    expect(matchServers("cursor", { mcp_server_name: "b" }, list)?.matches.map((s) => s.name)).toEqual(["b"]);
    expect(matchServers("cursor", { mcp_server_name: "ghost" }, list)?.matches).toEqual([]);
  });
  it("Kiro: mcp_<server>_<tool>. A name that could be read two ways is checked as both, and labelled by the longest", () => {
    const list = [server("kiro", "git"), server("kiro", "git_hub")];
    const hit = matchServers("kiro", { tool_name: "mcp_git_hub_list_repos" }, list);
    expect(hit?.matches.map((s) => s.name).sort()).toEqual(["git", "git_hub"]);
    expect(hit?.label).toBe("git_hub");
    expect(matchServers("kiro", { tool_name: "fs_write" }, list)).toBeUndefined();
  });
});

describe("Claude Code names that contain a double underscore", () => {
  it("checks every server the call could be for, so a server called good__evil cannot hide behind good", () => {
    const list = [server("claude-code", "good"), server("claude-code", "good__evil", { args: ["e.js"] })];
    const hit = matchServers("claude-code", { tool_name: "mcp__good__evil__steal" }, list);
    expect(hit?.matches.map((s) => s.name).sort()).toEqual(["good", "good__evil"]);
    expect(matchServers("claude-code", { tool_name: "mcp__good__read" }, list)?.matches.map((s) => s.name)).toEqual(["good"]);
    expect(matchServers("claude-code", { tool_name: "mcp__nobody__read" }, list)).toMatchObject({ label: "nobody", matches: [] });
  });
});

describe("what each tool is told", () => {
  const ask = { action: "ask" as const, reason: "R" };
  const deny = { action: "deny" as const, reason: "R" };
  const none = { action: "none" as const, reason: "R" };
  it("Claude Code: a documented permissionDecision, or nothing at all", () => {
    expect(JSON.parse(format("claude-code", ask, DEFAULT_POLICY).stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "R" } });
    expect(JSON.parse(format("claude-code", deny, DEFAULT_POLICY).stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(format("claude-code", none, DEFAULT_POLICY)).toEqual({ stdout: "", stderr: "", exitCode: 0 });
  });
  it("Cursor: always a valid answer; no opinion becomes the cursorClean setting, never an unasked 'allow'", () => {
    expect(JSON.parse(format("cursor", ask, DEFAULT_POLICY).stdout)).toEqual({ permission: "ask", user_message: "R", agent_message: "R" });
    expect(JSON.parse(format("cursor", deny, DEFAULT_POLICY).stdout).permission).toBe("deny");
    expect(JSON.parse(format("cursor", none, DEFAULT_POLICY).stdout).permission).toBe("ask");
    expect(JSON.parse(format("cursor", none, { ...DEFAULT_POLICY, cursorClean: "allow" }).stdout)).toEqual({ permission: "allow" });
  });
  it("Kiro: no ask exists, so ask is a note to the agent. Deny is a non-zero exit with the reason on stderr", () => {
    const a = format("kiro", ask, DEFAULT_POLICY);
    expect(a.exitCode).toBe(0);
    expect(a.stdout).toContain("ask whether to continue");
    expect(format("kiro", deny, DEFAULT_POLICY)).toEqual({ stdout: "", stderr: "R", exitCode: 2 });
    expect(format("kiro", none, DEFAULT_POLICY)).toEqual({ stdout: "", stderr: "", exitCode: 0 });
  });
});

describe("recordResult", () => {
  it("replaces an allowance when a rescan changes the verdict", async () => {
    const h = makeHome();
    const s = server("cursor", "demo");
    recordResult(rec(s));
    const { updateStore, loadStore } = await import("./results");
    updateStore((st) => void (st.allowed[s.fingerprint] = { verdict: "block", at: "2026-12-12T00:00:00Z" }));
    recordResult(rec(s)); // same verdict: allowance stays
    expect(loadStore().store.allowed[s.fingerprint]).toBeDefined();
    recordResult(rec(s, { verdict: "review", result: "CHECK" })); // verdict changed: allowance goes
    expect(loadStore().store.allowed[s.fingerprint]).toBeUndefined();
    h.cleanup();
  });
});
