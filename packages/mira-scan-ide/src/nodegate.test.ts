import { describe, expect, it } from "vitest";
import { main, nodeGate } from "./cli";

const SENTENCE = (v: string): string => `Mira Scan needs Node 22.13 or newer (this computer has ${v}). Update Node, or remove the Mira Scan plugin.`;

describe("the Node version guard", () => {
  it("lets Node 22.13 and newer through", () => {
    for (const v of ["22.13.0", "22.23.2", "24.0.0", "100.0.0"]) expect(nodeGate(["hook", "claude-code"], v), v).toBeUndefined();
  });
  it("Claude Code's before-call hook asks, in Claude Code's format, and exits 0", () => {
    for (const argv of [["hook", "claude-code"], ["hook", "claude-code", "--event", "pre"]]) {
      const g = nodeGate(argv, "20.11.1")!;
      expect(g.exitCode).toBe(0);
      expect(g.stderr).toBe("");
      expect(JSON.parse(g.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: SENTENCE("20.11.1") } });
    }
  });
  it("other hook events and clients print nothing and exit 0", () => {
    for (const argv of [["hook", "claude-code", "--event", "post"], ["hook", "claude-code", "--event", "start"], ["hook", "cursor"], ["hook", "kiro", "--event", "pre"]]) {
      expect(nodeGate(argv, "22.12.9"), argv.join(" ")).toEqual({ stdout: "", stderr: "", exitCode: 0 });
    }
  });
  it("ensure-scan prints a systemMessage and exits 0", () => {
    expect(nodeGate(["ensure-scan"], "18.0.0")).toEqual({ stdout: JSON.stringify({ systemMessage: SENTENCE("18.0.0") }), stderr: "", exitCode: 0 });
  });
  it("mcp and every other command print the sentence on stderr and exit 1", () => {
    for (const argv of [["mcp"], ["status"], ["scan", "--run-commands"], []]) expect(nodeGate(argv, "22.12.0"), argv.join(" ")).toEqual({ stdout: "", stderr: `${SENTENCE("22.12.0")}\n`, exitCode: 1 });
  });
  it("main runs the guard first, so a current Node reaches the normal path", async () => {
    const out: string[] = [];
    expect(await main(["--help"], (l) => void out.push(l))).toBe(0);
    expect(out.join("\n")).toContain("Usage:");
  });
});
