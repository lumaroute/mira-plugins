// Adds and removes the hook in a coding tool's own settings file. Careful on purpose, because the file is the
// person's: it is backed up first, a file with comments is never rewritten (a rewrite would lose them), other
// hooks are left alone, and a hook file this tool did not create is never overwritten.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomBytes } from "crypto";
import { parseJsonc } from "./jsonc";
import { dataDir } from "./results";
import type { HookClient, Policy } from "./hook";
import type { HookEvent } from "./guard";

/** Every command this tool writes carries this flag, which is how its own entries are found again. */
export const MARKER = "--managed-by mira-scan-ide";

export interface InstallEnv {
  home: string;
  cwd: string;
  /** Kiro: write the hook into this project instead of the home folder. */
  project?: boolean;
  /** Where backups go. */
  backupDir?: string;
  node?: string;
  cliJs?: string;
}

export interface InstallResult {
  file: string;
  action: "added" | "updated" | "removed" | "nothing-to-remove";
  backup?: string;
  note?: string;
  /** The entry that lets the person answer inside the tool (the plugin's own MCP server). */
  mcp?: { file: string; action: "added" | "updated" | "removed" | "nothing-to-remove" | "kept"; backup?: string; note?: string };
}

/** The name of the plugin's own entry in a tool's MCP config. */
export const MCP_NAME = "mira-scan-ide";
type Guided = Policy & { guided?: boolean };

/** Double-quoted for a POSIX shell: ", \\, $ and ` are escaped. On Windows only " is, as cmd and PowerShell read it. */
const q = (s: string): string => `"${s.replace(process.platform === "win32" ? /"/g : /(["\\$`])/g, "\\$1")}"`;

function hookArgs(client: HookClient, policy: Guided, event: HookEvent): string[] {
  if (event !== "pre") return ["hook", client, "--event", event, ...MARKER.split(" ")];
  const flags = ["--on-unscanned", policy.unscanned, "--on-check", policy.check, "--on-problems", policy.problems, ...(client === "cursor" ? ["--cursor-clean", policy.cursorClean] : []), ...(policy.guided ? ["--guided"] : [])];
  return ["hook", client, ...flags, ...MARKER.split(" ")];
}

/** The hook as one shell command line (Cursor and Kiro run their hooks through a shell). */
export function hookCommand(client: HookClient, policy: Guided, env: Pick<InstallEnv, "node" | "cliJs"> = {}, event: HookEvent = "pre"): string {
  const node = env.node ?? process.execPath;
  const cli = env.cliJs ?? fs.realpathSync(process.argv[1]);
  return `${q(node)} ${q(cli)} ${hookArgs(client, policy, event).join(" ")}`;
}

/**
 * The hook in Claude Code's exec form: the program and its arguments, run with no shell. A shell-form line breaks
 * where Claude Code uses PowerShell (Windows without Git Bash), and with onFailure "block" that would stop every call.
 */
export function hookExec(client: HookClient, policy: Guided, env: Pick<InstallEnv, "node" | "cliJs"> = {}, event: HookEvent = "pre"): { command: string; args: string[] } {
  return { command: env.node ?? process.execPath, args: [env.cliJs ?? fs.realpathSync(process.argv[1]), ...hookArgs(client, policy, event)] };
}

/**
 * Where the plugin's own MCP entry goes. Claude Code keeps user-level servers in ~/.claude.json. Always the person's own
 * file, even for `kiro --project`: an entry in a project file is judged like any other project server (and the file
 * may be committed).
 */
export function mcpConfigFile(client: HookClient, env: Pick<InstallEnv, "home">): string {
  if (client === "claude-code") return path.join(env.home, ".claude.json");
  if (client === "cursor") return path.join(env.home, ".cursor", "mcp.json");
  return path.join(env.home, ".kiro", "settings", "mcp.json");
}

const isOurMcp = (e: unknown): boolean => isObj(e) && Array.isArray(e.args) && e.args.includes("--managed-by") && e.args.includes(MCP_NAME) && e.args.includes("mcp");

export function settingsFile(client: HookClient, env: InstallEnv): string {
  if (client === "claude-code") return path.join(env.home, ".claude", "settings.json");
  if (client === "cursor") return path.join(env.home, ".cursor", "hooks.json");
  return path.join(env.project ? env.cwd : env.home, ".kiro", "hooks", "mira-scan.json");
}

function backup(file: string, dir: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${path.basename(path.dirname(file))}-${path.basename(file)}`);
  fs.copyFileSync(file, dest);
  return dest;
}

function writeJson(file: string, value: unknown, indent: string | number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o644;
  fs.writeFileSync(tmp, JSON.stringify(value, null, indent) + "\n", { mode });
  fs.renameSync(tmp, file);
}

function indentOf(text: string): string | number {
  const m = text.match(/\n([ \t]+)"/);
  return m ? m[1] : 2;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isOurs = (h: unknown): boolean => isObj(h) && typeof h.command === "string" && (h.command.includes(MARKER) || (Array.isArray(h.args) && h.args.join(" ").includes(MARKER)));
const groupHasOurs = (g: unknown): boolean => isObj(g) && Array.isArray(g.hooks) && g.hooks.some(isOurs);

/** Read a settings file for editing. Refuses anything a rewrite would damage. */
function readForEdit(file: string, hint: string): { root: Obj; indent: string | number; existed: boolean } {
  if (!fs.existsSync(file)) return { root: {}, indent: 2, existed: false };
  const text = fs.readFileSync(file, "utf8");
  let parsed;
  try {
    parsed = parseJsonc(text);
  } catch (e) {
    throw new Error(`${file} is not valid JSON, so it was left alone (${e instanceof Error ? e.message : String(e)}).`);
  }
  // JSON.parse rounds integers beyond 2^53, so rewriting would change them. Leave such a file alone.
  if (/[:\[,]\s*-?\d{16,}\s*[,\]}]/.test(text)) throw new Error(`${file} holds a whole number too large to rewrite without changing it, so it was left alone. Add this by hand:\n${hint}`);
  if (parsed.lossy) throw new Error(`${file} has comments or trailing commas, and rewriting it would lose them, so it was left alone. Add this by hand:\n${hint}`);
  if (!isObj(parsed.value)) throw new Error(`${file} does not hold a JSON object, so it was left alone.`);
  return { root: parsed.value, indent: indentOf(text), existed: true };
}

const PRE_TIMEOUT = 90; // one call can read the tool list (up to 15 s), scan (up to 20 s) and read again to check the scan saw the same list (up to 15 s), with program starts in between

/** Edit a JSON file we do not own: backed up first, never rewritten if that would lose comments. */
function editJson(file: string, hint: string, bdir: string, change: (root: Obj) => "added" | "updated" | "removed" | "nothing-to-remove" | "kept", create = true): { action: "added" | "updated" | "removed" | "nothing-to-remove" | "kept"; backup?: string } {
  if (!create && !fs.existsSync(file)) return { action: "nothing-to-remove" };
  const { root, indent, existed } = readForEdit(file, hint);
  const action = change(root);
  if (action === "nothing-to-remove" || action === "kept") return { action };
  const b = existed ? backup(file, bdir) : undefined;
  writeJson(file, root, indent);
  return { action, backup: b };
}

function setMcpEntry(root: Obj, client: HookClient, env: InstallEnv): "added" | "updated" | "kept" {
  const servers = isObj(root.mcpServers) ? root.mcpServers : (root.mcpServers = {});
  const have = (servers as Obj)[MCP_NAME];
  if (have !== undefined && !isOurMcp(have)) return "kept";
  const entry = { ...(client === "claude-code" ? { type: "stdio" } : {}), command: env.node ?? process.execPath, args: [env.cliJs ?? fs.realpathSync(process.argv[1]), "mcp", "--managed-by", MCP_NAME] };
  (servers as Obj)[MCP_NAME] = entry;
  return have === undefined ? "added" : "updated";
}

export function install(client: HookClient, policy: Guided, env: InstallEnv): InstallResult {
  const file = settingsFile(client, env);
  const bdir = env.backupDir ?? path.join(dataDir(), "backups");
  const command = hookCommand(client, policy, env);
  const post = hookCommand(client, policy, env, "post");
  const start = hookCommand(client, policy, env, "start");
  const exec = (event: HookEvent) => ({ type: "command", ...hookExec(client, policy, env, event) });

  let result: InstallResult;
  if (client === "kiro") {
    const mk = (name: string, description: string, trigger: string, cmd: string, timeout: number) => ({ name, description, trigger, matcher: "@mcp", action: { type: "command", command: cmd }, timeout });
    const entry = { version: "v1", hooks: [mk("mira-scan", "Warns before using an MCP server whose tool list changed, or that Mira Scan found something in.", "PreToolUse", command, PRE_TIMEOUT), mk("mira-scan-after", "Notes that a tool ran after Mira Scan asked, so it does not ask again.", "PostToolUse", post, 10)] };
    if (fs.existsSync(file) && !fs.readFileSync(file, "utf8").includes(MARKER)) throw new Error(`${file} already exists and was not created by this tool, so it was left alone.`);
    const existed = fs.existsSync(file);
    const b = backup(file, bdir);
    writeJson(file, entry, 2);
    result = { file, action: existed ? "updated" : "added", backup: b, note: env.project ? "Applies to this project only. The file holds paths on this computer: add .kiro/hooks/mira-scan.json to the project's .gitignore." : "Kiro CLI reads this global folder. The Kiro IDE may only read a project's .kiro/hooks, so run again with --project inside each project." };
  } else {
    const snippet = JSON.stringify(client === "claude-code" ? { hooks: { PreToolUse: [{ matcher: "mcp__.*", hooks: [exec("pre")] }], PostToolUse: [{ matcher: "mcp__.*", hooks: [exec("post")] }], SessionStart: [{ matcher: "startup|resume", hooks: [exec("start")] }] } } : { version: 1, hooks: { beforeMCPExecution: [{ command, timeout: PRE_TIMEOUT, failClosed: true }], afterMCPExecution: [{ command: post }], sessionStart: [{ command: start }] } }, null, 2);
    let updated = false;
    const r = editJson(file, snippet, bdir, (root) => {
      const hooks = (isObj(root.hooks) ? root.hooks : (root.hooks = {})) as Obj;
      if (client === "claude-code") {
        const put = (key: string, group: Obj): void => {
          const list = Array.isArray(hooks[key]) ? (hooks[key] as unknown[]) : [];
          if (list.some(groupHasOurs)) updated = true;
          // Only our own hook goes. The person's other hooks in the same group stay, as in uninstall.
          const kept = list
            .map((g) => (groupHasOurs(g) ? { ...(g as Obj), hooks: ((g as Obj).hooks as unknown[]).filter((h) => !isOurs(h)) } : g))
            .filter((g) => !(isObj(g) && Array.isArray(g.hooks) && g.hooks.length === 0));
          kept.push(group);
          hooks[key] = kept;
        };
        // onFailure "block": if this hook cannot run or times out, Claude Code stops the call instead of going ahead (v2.1.295 and later).
        put("PreToolUse", { matcher: "mcp__.*", hooks: [{ ...exec("pre"), timeout: PRE_TIMEOUT, onFailure: "block" }] });
        put("PostToolUse", { matcher: "mcp__.*", hooks: [{ ...exec("post"), timeout: 10 }] });
        put("SessionStart", { matcher: "startup|resume", hooks: [{ ...exec("start"), timeout: 10 }] });
      } else {
        if (root.version === undefined) root.version = 1;
        const put = (key: string, h: Obj): void => {
          const list = Array.isArray(hooks[key]) ? (hooks[key] as unknown[]) : [];
          const kept = list.filter((x) => !isOurs(x));
          if (kept.length !== list.length) updated = true;
          kept.push(h);
          hooks[key] = kept;
        };
        // failClosed: a crash or a timeout stops the call. Cursor lets it through by default, and recommends this for a security hook.
        put("beforeMCPExecution", { command, timeout: PRE_TIMEOUT, failClosed: true });
        put("afterMCPExecution", { command: post, timeout: 10 });
        put("sessionStart", { command: start, timeout: 10 });
      }
      return updated ? "updated" : "added";
    });
    result = { file, action: r.action === "updated" ? "updated" : "added", backup: r.backup };
  }

  // The entry that lets the person answer inside the tool. Left alone if a different entry already has this name.
  const mcpFile = mcpConfigFile(client, env);
  const hint = JSON.stringify({ mcpServers: { [MCP_NAME]: { command: "node", args: ["<path to mira-scan-ide>/dist/cli.js", "mcp", "--managed-by", MCP_NAME] } } }, null, 2);
  const m = editJson(mcpFile, hint, bdir, (root) => setMcpEntry(root, client, env));
  result.mcp = { file: mcpFile, action: m.action, backup: m.backup, note: m.action === "kept" ? `${mcpFile} already has a server named "${MCP_NAME}" that this tool did not write, so it was left alone.` : client === "claude-code" ? "Quit Claude Code before installing: it rewrites this file while it runs, and can undo the change." : undefined };
  return result;
}

export function uninstall(client: HookClient, env: InstallEnv): InstallResult {
  const file = settingsFile(client, env);
  const bdir = env.backupDir ?? path.join(dataDir(), "backups");
  let result: InstallResult;
  if (!fs.existsSync(file)) result = { file, action: "nothing-to-remove" };
  else if (client === "kiro") {
    if (!fs.readFileSync(file, "utf8").includes(MARKER)) result = { file, action: "nothing-to-remove", note: "This file was not created by this tool, so it was left alone." };
    else {
      const b = backup(file, bdir);
      fs.rmSync(file);
      result = { file, action: "removed", backup: b };
    }
  } else {
    const r = editJson(file, "(remove the entries whose command contains --managed-by mira-scan-ide)", bdir, (root) => {
      const hooks = isObj(root.hooks) ? root.hooks : undefined;
      if (!hooks) return "nothing-to-remove";
      let removed = false;
      for (const key of ["PreToolUse", "PostToolUse", "SessionStart", "beforeMCPExecution", "afterMCPExecution", "sessionStart"]) {
        const list = Array.isArray(hooks[key]) ? (hooks[key] as unknown[]) : [];
        // Inside a matcher group only our own hook goes. The person's other hooks in the same group stay.
        const kept = list
          .map((x) => (isObj(x) && Array.isArray(x.hooks) ? { ...x, hooks: x.hooks.filter((h) => !isOurs(h)) } : x))
          .filter((x) => !(isObj(x) && Array.isArray(x.hooks) && x.hooks.length === 0) && !isOurs(x));
        if (JSON.stringify(kept) === JSON.stringify(list)) continue;
        removed = true;
        if (kept.length) hooks[key] = kept;
        else delete hooks[key];
      }
      if (!removed) return "nothing-to-remove";
      if (Object.keys(hooks).length === 0) delete root.hooks;
      return "removed";
    }, false);
    result = { file, action: r.action === "removed" ? "removed" : "nothing-to-remove", backup: r.backup };
  }
  // Kiro --project: the entry is in the person's own file, shared by every project, so it stays. An older version put it
  // in the project's file: that one is removed.
  const shared = client === "kiro" && env.project === true;
  const mcpFile = shared ? path.join(env.cwd, ".kiro", "settings", "mcp.json") : mcpConfigFile(client, env);
  const m = editJson(mcpFile, `(remove the "${MCP_NAME}" entry from mcpServers)`, bdir, (root) => {
    const servers = isObj(root.mcpServers) ? root.mcpServers : undefined;
    if (!servers || !isOurMcp(servers[MCP_NAME])) return "nothing-to-remove";
    delete servers[MCP_NAME];
    return "removed";
  }, false);
  result.mcp = { file: mcpFile, action: m.action, backup: m.backup, ...(shared ? { note: `The "${MCP_NAME}" server in ${mcpConfigFile(client, env)} is shared by every project. Run uninstall kiro without --project to remove it.` } : {}) };
  return result;
}

export const defaultInstallEnv = (cwd = process.cwd()): InstallEnv => ({ home: process.env.HOME || process.env.USERPROFILE || os.homedir(), cwd });
