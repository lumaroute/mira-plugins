// How each coding tool talks to a hook: which server a tool call is for, and how to write "ask" or "deny" in the
// tool's own format. When to ask is decided in guard.ts and machine.ts.
//
// The plugin never says a server is safe. When it has nothing to say it stays silent, so the tool's own approval applies.
//
// Input and output formats come from each tool's hook documentation:
//   Claude Code  PreToolUse. stdin: tool_name "mcp__<server>__<tool>". stdout: hookSpecificOutput.permissionDecision.
//   Cursor       beforeMCPExecution. stdin: mcp_server_name. stdout: {permission, user_message, agent_message}.
//   Kiro         PreToolUse. stdin: tool_name "mcp_<server>_<tool>", sanitized (lower case, "_" for "-"). Exit 0: stdout
//                goes to the agent. Other exit: blocks.
//                Kiro has no "ask" for a hook, so "ask" becomes a note to the agent to ask the person.
import type { ClientServer } from "./types";

export type HookClient = "claude-code" | "cursor" | "kiro";
export const HOOK_CLIENTS: HookClient[] = ["claude-code", "cursor", "kiro"];

export interface Policy {
  /** No result for this server yet, or its command or URL changed since the last scan. */
  unscanned: "ask" | "deny";
  /** Mira Scan said CHECK. */
  check: "ask" | "none" | "deny";
  /** Mira Scan said PROBLEMS FOUND. */
  problems: "ask" | "deny";
  /** Cursor needs a valid answer even when there is no opinion. "ask" leaves Cursor's own prompt in charge. */
  cursorClean: "ask" | "allow";
}
export const DEFAULT_POLICY: Policy = { unscanned: "ask", check: "ask", problems: "ask", cursorClean: "ask" };

export interface Decision {
  action: "none" | "ask" | "deny";
  reason: string;
}

const RANK = { none: 0, ask: 1, deny: 2 } as const;
const strictest = (list: Decision[]): Decision => list.reduce((w, d) => (RANK[d.action] > RANK[w.action] ? d : w));

const norm = (s: string): string => s.replace(/[^a-zA-Z0-9_-]/g, "_");
const alnum = (s: string): string => s.replace(/[^a-zA-Z0-9]/g, "_");

interface Payload {
  tool_name?: unknown;
  mcp_server_name?: unknown;
  cwd?: unknown;
  hook_event_name?: unknown;
}

/** Which server is this call for? Returns undefined when it is not an MCP call at all. */
export function matchServers(client: HookClient, p: Payload, servers: ClientServer[]): { label: string; matches: ClientServer[] } | undefined {
  const tool = typeof p.tool_name === "string" ? p.tool_name : "";
  if (client === "cursor") {
    const name = typeof p.mcp_server_name === "string" ? p.mcp_server_name : "";
    return { label: name || "an unnamed server", matches: servers.filter((s) => s.name === name) };
  }
  // Server names can contain "__" or "_", so a tool name can be read more than one way. Every server it could be for is checked.
  if (client === "claude-code") {
    if (!tool.startsWith("mcp__")) return undefined;
    const matches = servers.filter((s) => tool.startsWith(`mcp__${norm(s.name)}__`));
    const longest = matches.reduce((w, s) => (s.name.length > w.length ? s.name : w), "");
    return { label: longest || (tool.split("__")[1] ?? ""), matches };
  }
  // Kiro sends a sanitized id: lower case, with "-" and other characters as "_". Compared without case for that reason.
  const id = tool.toLowerCase();
  if (!id.startsWith("mcp_")) return undefined;
  const matches = servers.filter((s) => id.startsWith(`mcp_${alnum(s.name).toLowerCase()}_`) || id.startsWith(`mcp_${s.name.toLowerCase()}_`));
  const longest = matches.reduce((w, s) => (s.name.length > w.length ? s.name : w), "");
  return { label: longest || (tool.split("_")[1] ?? tool), matches };
}

export interface HookOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export function format(client: HookClient, d: Decision, policy: Policy): HookOutput {
  if (client === "claude-code") {
    if (d.action === "none") return { stdout: "", stderr: "", exitCode: 0 };
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: d.action, permissionDecisionReason: d.reason } }), stderr: "", exitCode: 0 };
  }
  if (client === "cursor") {
    const permission = d.action === "none" ? policy.cursorClean : d.action;
    const body: Record<string, string> = { permission };
    if (permission !== "allow" && d.action !== "none") {
      body.user_message = d.reason;
      body.agent_message = d.reason;
    }
    return { stdout: JSON.stringify(body), stderr: "", exitCode: 0 };
  }
  // kiro
  if (d.action === "none") return { stdout: "", stderr: "", exitCode: 0 };
  if (d.action === "deny") return { stdout: "", stderr: d.reason, exitCode: 2 };
  return { stdout: `${d.reason} Before using this tool, tell the person about this and ask whether to continue.`, stderr: "", exitCode: 0 };
}

