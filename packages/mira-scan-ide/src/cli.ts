#!/usr/bin/env node
// mira-scan-ide: reads the MCP servers your AI coding tools have installed, starts them if you allow it, and scans
// them with the `mira-scan` command. It prints what Mira Scan printed. It adds no checks and makes no judgements.
import { ensureScan, realStartInstall, SCAN_PACKAGE } from "./bootstrap";
import * as fs from "fs";
import * as path from "path";
import { ALL_CLIENTS, CLIENT_LABELS, defaultContext, discoverClients } from "./discover";
import { resolveConnection, type ConnectContext } from "./connection";
import { draftRemoteConfig } from "./draft";
import { defaultDraftDir, URL_SECRET } from "./run";
import { DEFAULT_POLICY, HOOK_CLIENTS, type HookClient, type Policy } from "./hook";
import { DEFAULT_GUARD_POLICY, handleEvent, hasConsent, isTrustedEntry, scanAndRecord, uniqueServers, warmAll, type GuardPolicy, type HookEvent } from "./guard";
import { checkCommand, decideCommand, defaultIo, maintainCommand, serversNamed, statusCommand, type Io, type TerminalDecision } from "./commands";
import { ensureDatabase } from "./db";
import { loadState } from "./state";
import { selfCommand } from "./warn";
import { runMcpServer } from "./mcpserver";
import { defaultInstallEnv, install, uninstall } from "./install";
import type { ClientId } from "./types";

const HELP = `mira-scan-ide: scan the MCP servers your AI coding tools use, and warn when one changes

Usage:
  mira-scan-ide list   [options]    show the servers each tool has installed and whether they can be scanned
  mira-scan-ide draft  [options]    write the remote-server config for each one (no scanning, no secrets)
  mira-scan-ide scan   [options]    scan them with the mira-scan command; a clean first scan also saves the tool list as your baseline
  mira-scan-ide check  [server]     read each server's tool list now and compare it with the accepted version (no scan)
  mira-scan-ide status              the accepted version, the last read, and your decisions, per server
  mira-scan-ide accept <server>     make the server's current tool list your accepted version      (needs a terminal)
  mira-scan-ide dismiss <server>    go ahead with this version; asked once more later (not for PROBLEMS FOUND)  (needs a terminal)
  mira-scan-ide block <server>      stop every call to this version                                (needs a terminal)
  mira-scan-ide unblock <server>    stop blocking it                                               (needs a terminal)
  mira-scan-ide rollback <server>   go back to the version you accepted before                     (needs a terminal)
  mira-scan-ide forget <server>     delete what is saved about a server                            (needs a terminal)
  mira-scan-ide install <tool>      add the hooks, and the "mira-scan-ide" server that lets you answer inside the tool
                                    (<tool>: ${HOOK_CLIENTS.join(", ")})
  mira-scan-ide uninstall <tool>    remove them again

Options:
  --client <id>       only this tool (repeatable). One of: ${ALL_CLIENTS.join(", ")}
  --server <name>     scan: only the server with this name
  --cwd <folder>      the project folder to read project-level configs from (default: here)
  --run-commands      scan, check, accept: start the programs your config launches, so they can be read and scanned.
                      They run on this computer with your permissions, as your IDE would run them. Passing it also lets
                      the hook start that same program later to see whether its tool list changed.
  --trust-project     let a project-level config (for example a cloned repo's .mcp.json) read your environment
                      variables and files. Off by default: a repository could otherwise ask for your tokens.
  --fail-on <level>   scan: block (default) or review. Passed to Mira Scan.
  --out <folder>      draft: where to write the files (default: ${defaultDraftDir()})

Hook policy (install). What the hook does:
  --on-problems <ask|deny>        PROBLEMS FOUND   (default ask)
  --on-check <ask|none|deny>      CHECK            (default ask)
  --on-unscanned <ask|deny>       no result yet, or the tool list could not be read (default ask)
  --cursor-clean <ask|allow>      Cursor only: its answer when there is nothing to say (default ask: Cursor's own prompt stays in charge)
  --guided                        stop the first call to a server that changed, until you answer (default: ask)
  --project                       Kiro: install into this project's .kiro/hooks (default: your home folder)
It asks once per session about a changed version, and reminds you once more in a later session. PROBLEMS FOUND is asked
about in every session until you accept or block it. It never says a server is safe.
  -h, --help

Tool-only commands (the tools run them): hook <tool> [--event pre|post|start], mcp, warm <tool>,
  scan --fingerprint <fp> (the hook's background scan: only that entry, and a program only if you allowed that entry).
Needs the mira-scan command on your PATH (or set MIRA_SCAN_BIN).`;

interface Args {
  cmd?: string;
  rest: string[];
  policy: Policy;
  project: boolean;
  clients: ClientId[];
  cwd: string;
  runCommands: boolean;
  trustProject: boolean;
  failOn?: "block" | "review";
  out?: string;
  help: boolean;
  event: HookEvent;
  guided: boolean;
  server?: string;
  /** scan: only the entry with this fingerprint (the hook's background scan). */
  fingerprint?: string;
  session?: string;
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { rest: [], policy: { ...DEFAULT_POLICY }, project: false, clients: [], cwd: process.cwd(), runCommands: false, trustProject: false, help: false, event: "pre", guided: false };
  const rest = [...argv];
  function take(flag: string): string {
    const v = rest.shift();
    if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  }
  const choose = <T extends string>(flag: string, allowed: readonly T[]): T => {
    const v = take(flag);
    if (!(allowed as readonly string[]).includes(v)) throw new Error(`${flag} must be one of: ${allowed.join(", ")}`);
    return v as T;
  };
  while (rest.length) {
    const t = rest.shift() as string;
    if (t === "-h" || t === "--help") a.help = true;
    else if (t === "--client") {
      const v = take(t);
      if (!(ALL_CLIENTS as string[]).includes(v)) throw new Error(`unknown client "${v}". Choose from: ${ALL_CLIENTS.join(", ")}`);
      a.clients.push(v as ClientId);
    } else if (t === "--cwd") a.cwd = path.resolve(take(t));
    else if (t === "--run-commands") a.runCommands = true;
    else if (t === "--trust-project") a.trustProject = true;
    else if (t === "--fail-on") {
      const v = take(t);
      if (v !== "block" && v !== "review") throw new Error("--fail-on must be block or review");
      a.failOn = v;
    } else if (t === "--out") a.out = path.resolve(take(t));
    else if (t === "--on-problems") a.policy.problems = choose(t, ["ask", "deny"] as const);
    else if (t === "--on-check") a.policy.check = choose(t, ["ask", "none", "deny"] as const);
    else if (t === "--on-unscanned") a.policy.unscanned = choose(t, ["ask", "deny"] as const);
    else if (t === "--cursor-clean") a.policy.cursorClean = choose(t, ["ask", "allow"] as const);
    else if (t === "--project") a.project = true;
    else if (t === "--guided") a.guided = true;
    else if (t === "--event") a.event = choose(t, ["pre", "post", "start"] as const);
    else if (t === "--server") a.server = take(t);
    else if (t === "--fingerprint") a.fingerprint = take(t);
    else if (t === "--session") a.session = take(t);
    else if (t === "--managed-by") take(t); // marks the hook command this tool wrote, so it can be found again
    else if (!t.startsWith("-") && !a.cmd) a.cmd = t;
    else if (!t.startsWith("-")) a.rest.push(t);
    else throw new Error(`unknown option ${t}`);
  }
  return a;
}

function table(rows: string[][]): string {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]))).join("  ")).join("\n");
}

const unique = uniqueServers;

/** The hook a coding tool runs. It writes only what the tool expects on stdout and stderr, and must never crash into silence. */
/** Reads all of stdin. A blocking read of fd 0 can fail with EAGAIN when the tool has not written yet, so this waits for the stream. */
export async function readStdin(stream: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin, timeoutMs = 5_000): Promise<string> {
  if (stream.isTTY) return "";
  const chunks: Buffer[] = [];
  let timer: NodeJS.Timeout | undefined;
  const read = (async () => {
    for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
  })();
  const timeout = new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)));
  await Promise.race([read, timeout]);
  clearTimeout(timer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function hookMain(argv: string[], io = { stdin: () => readStdin(), stdout: (s: string) => process.stdout.write(s), stderr: (s: string) => process.stderr.write(s) }): Promise<number> {
  const client = argv[0] as HookClient;
  if (!HOOK_CLIENTS.includes(client)) {
    io.stderr(`mira-scan-ide hook: unknown tool "${argv[0]}". Choose from: ${HOOK_CLIENTS.join(", ")}\n`);
    return 1;
  }
  let policy: GuardPolicy = { ...DEFAULT_GUARD_POLICY };
  let event: HookEvent = "pre";
  try {
    const a = parseArgs(["hook", ...argv.slice(1)]);
    policy = { ...a.policy, guided: a.guided };
    event = a.event;
  } catch {
    /* a flag this version does not know: keep the defaults, which ask */
  }
  let stdin = "";
  try {
    stdin = await io.stdin();
  } catch {
    /* no input: the guard treats it as an error and asks */
  }
  const o = await handleEvent(client, event, stdin, policy);
  if (o.stdout) io.stdout(o.stdout);
  if (o.stderr) io.stderr(o.stderr);
  return o.exitCode;
}

export const MIN_NODE = "22.13.0";

const olderThan = (version: string, min: string): boolean => {
  const a = version.split(".").map((n) => parseInt(n, 10) || 0);
  const b = min.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) < b[i];
  return false;
};

/**
 * Before anything loads node:sqlite or reads state: a Node older than 22.13 gets one plain sentence, in the form each
 * caller can show. Returns undefined when Node is new enough. `version` is a parameter so tests need not fake process.versions.
 */
export function nodeGate(argv: string[], version: string = process.versions.node): { stdout: string; stderr: string; exitCode: number } | undefined {
  if (!olderThan(version, MIN_NODE)) return undefined;
  const sentence = `Mira Scan needs Node 22.13 or newer (this computer has ${version}). Update Node, or remove the Mira Scan plugin.`;
  if (argv[0] === "hook") {
    const ev = argv.indexOf("--event");
    const event = ev >= 0 ? argv[ev + 1] : "pre";
    if (argv[1] === "claude-code" && event === "pre") return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: sentence } }), stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "", exitCode: 0 };
  }
  if (argv[0] === "ensure-scan") return { stdout: JSON.stringify({ systemMessage: sentence }), stderr: "", exitCode: 0 };
  return { stdout: "", stderr: `${sentence}\n`, exitCode: 1 };
}

/** Commands that read or write the plugin's saved state need the shared database. */
const NEEDS_DATABASE = new Set(["status", "check", "accept", "dismiss", "block", "unblock", "rollback", "forget", "scan", "warm"]);

export async function main(argv: string[], out: (s: string) => void = console.log): Promise<number> {
  const gate = nodeGate(argv);
  if (gate) {
    if (gate.stdout) out(gate.stdout);
    if (gate.stderr) process.stderr.write(gate.stderr);
    return gate.exitCode;
  }
  if (argv[0] === "hook") return hookMain(argv.slice(1));
  if (argv[0] === "mcp") {
    const ready = await ensureDatabase();
    if (!ready.ok) {
      process.stderr.write(`${ready.message}\n`);
      return 1;
    }
    await runMcpServer({ input: process.stdin, output: process.stdout });
    return 0;
  }
  if (argv[0] === "ensure-scan") {
    // The marketplace plugin's first SessionStart hook. It never blocks the session and never fails it.
    try {
      const r = ensureScan({ env: process.env, now: Date.now, startInstall: realStartInstall });
      if (r.message) out(JSON.stringify({ systemMessage: r.message }));
    } catch (e) {
      out(JSON.stringify({ systemMessage: `Mira Scan could not be set up for this plugin: ${(e as Error).message}. Install it with: npm install -g ${SCAN_PACKAGE}` }));
    }
    return 0;
  }
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    out(`Error: ${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  if (args.help || !args.cmd) {
    out(HELP);
    return args.help ? 0 : 2;
  }
  if (args.cmd === "allow" || args.cmd === "unallow") {
    out(`"${args.cmd}" is now "accept" (or "block" and "unblock"). Run: ${selfCommand("accept <server>")}`);
    return 2;
  }
  if (args.cmd === "install" || args.cmd === "uninstall") {
    const tool = args.rest[0] as HookClient | undefined;
    if (!tool || !HOOK_CLIENTS.includes(tool)) {
      out(`Error: name the tool: ${HOOK_CLIENTS.join(", ")}. The other tools have no documented hook, so they cannot be protected this way.`);
      return 2;
    }
    try {
      const env = { ...defaultInstallEnv(args.cwd), project: args.project };
      const r = args.cmd === "install" ? install(tool, { ...args.policy, guided: args.guided }, env) : uninstall(tool, env);
      out(`${CLIENT_LABELS[tool]}: hooks ${r.action.replace("-", " ")} (${r.file})`);
      if (r.backup) out(`Backup of the previous file: ${r.backup}`);
      if (r.note) out(r.note);
      if (r.mcp) {
        out(`${CLIENT_LABELS[tool]}: "mira-scan-ide" server ${r.mcp.action.replace("-", " ")} (${r.mcp.file})`);
        if (r.mcp.backup) out(`Backup of the previous file: ${r.mcp.backup}`);
        if (r.mcp.note) out(r.mcp.note);
      }
      if (args.cmd === "install") out(`Restart the tool, or start a new session, so it reads the hooks. Then run: ${selfCommand("scan --run-commands")} (or without it for URL servers). Hooks only start a program you allowed with --run-commands.`);
      return 0;
    } catch (e) {
      out(`Error: ${(e as Error).message}`);
      return 1;
    }
  }
  const base = defaultContext(args.cwd);
  const ctx: ConnectContext = { home: base.home, cwd: base.cwd, platform: base.platform, env: base.env, trustProject: args.trustProject };
  const found = discoverClients(base, args.clients.length ? args.clients : undefined);
  for (const p of found.problems) out(`Warning: ${p}`);
  if (found.servers.length === 0) {
    out(`No MCP servers found. Looked in ${found.filesRead.length} config file${found.filesRead.length === 1 ? "" : "s"}.`);
    return 0;
  }

  if (NEEDS_DATABASE.has(args.cmd)) {
    const ready = await ensureDatabase();
    if (!ready.ok) {
      out(ready.message);
      return 1;
    }
  }
  const io: Io = defaultIo(out);
  if (args.cmd === "warm") {
    await warmAll(args.rest[0] as HookClient, args.cwd, undefined, args.session);
    return 0;
  }
  if (args.cmd === "status") return statusCommand(found.servers, io);
  const named = args.server ?? args.rest[0];
  if (args.cmd === "check") {
    if (!named) return checkCommand(found.servers, ctx, args.runCommands, io);
    const { matches, ambiguous } = serversNamed(found.servers, named);
    if (ambiguous) out(`Error: that name fits more than one server: ${ambiguous.join(", ")}.`);
    return ambiguous ? 1 : checkCommand(matches, ctx, args.runCommands, io);
  }
  if (args.cmd === "accept" || args.cmd === "dismiss" || args.cmd === "block" || args.cmd === "unblock") {
    if (!named) {
      out(`Error: name the server, as shown by "${selfCommand("status")}".`);
      return 2;
    }
    return decideCommand(args.cmd as TerminalDecision, named, found.servers, ctx, args.runCommands, io);
  }
  if (args.cmd === "rollback" || args.cmd === "forget") {
    if (!named) {
      out(`Error: name the server, as shown by "${selfCommand("status")}".`);
      return 2;
    }
    return maintainCommand(args.cmd, named, found.servers, io);
  }

  if (args.cmd === "list") {
    const rows = [["TOOL", "SERVER", "WHERE", "KIND", "CAN BE SCANNED", "IDE APPROVAL"]];
    for (const s of found.servers) {
      const conn = s.spec.disabled ? undefined : resolveConnection(s, ctx);
      const can = s.spec.disabled ? "no: switched off in the IDE" : conn?.ok ? (conn.kind === "command" ? "yes, with --run-commands" : conn.transport === "http" && conn.urlSecrets.length ? `no: ${URL_SECRET}` : "yes") : `no: ${conn?.reason}`;
      rows.push([CLIENT_LABELS[s.client], s.name, s.scope, s.spec.transport === "remote" ? "URL" : "command", can, s.spec.autoApprove ? "skipped (auto-approve is on)" : "asks"]);
    }
    out(table(rows));
    return 0;
  }

  if (args.cmd === "draft") {
    const dir = args.out ?? defaultDraftDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let n = 0;
    for (const s of unique(found.servers)) {
      const conn = resolveConnection(s, ctx);
      if (!conn.ok) {
        out(`${s.name} (${CLIENT_LABELS[s.client]}): no draft, ${conn.reason}`);
        continue;
      }
      if (conn.kind === "command") {
        out(`${s.name} (${CLIENT_LABELS[s.client]}): no draft yet. It starts a program, so its address exists only while it runs. "scan --run-commands" drafts it then.`);
        continue;
      }
      if (conn.urlSecrets.length) {
        out(`${s.name} (${CLIENT_LABELS[s.client]}): no draft, ${URL_SECRET}.`);
        continue;
      }
      const file = path.join(dir, `${s.fingerprint}.json`);
      fs.writeFileSync(file, JSON.stringify(draftRemoteConfig(`${s.name} (${CLIENT_LABELS[s.client]})`, conn.url, conn.headers).config, null, 2) + "\n", { mode: 0o600 });
      out(`${s.name} (${CLIENT_LABELS[s.client]}): ${file}`);
      n++;
    }
    out(`${n} draft${n === 1 ? "" : "s"} written. They hold no secrets: header values come from environment variables at scan time.`);
    return 0;
  }

  if (args.cmd === "scan") {
    const rows = [["TOOL", "SERVER", "RESULT (from Mira Scan)", "FINDINGS"]];
    let exit = 0;
    // The hook's background scan names one entry by fingerprint. It is not a person asking, so it starts a program, or
    // reads a project file with the person's environment, only for an entry the person allowed that way before.
    const saved = args.fingerprint ? loadState().state.servers[args.fingerprint] : undefined;
    const allowed = (s: (typeof found.servers)[number]): boolean => !args.fingerprint || hasConsent(saved, s);
    const trusted = (s: (typeof found.servers)[number]): boolean => !args.fingerprint || isTrustedEntry(saved, s);
    // The name may be the cleaned one a warning shows, so it is matched the way accept and check match it.
    const by = args.server ? serversNamed(found.servers, args.server) : undefined;
    if (by?.ambiguous) {
      out(`Error: that name fits more than one server: ${by.ambiguous.join(", ")}.`);
      return 1;
    }
    const names = by && new Set(by.matches.map((m) => m.name));
    const picked = found.servers.filter((x) => (!names || names.has(x.name)) && (!args.fingerprint || x.fingerprint === args.fingerprint));
    for (const s of unique([...picked].sort((a, b) => Number(allowed(b)) - Number(allowed(a))))) {
      out(`Scanning ${s.name} (${CLIENT_LABELS[s.client]})...`);
      let o;
      try {
        o = await scanAndRecord(s, { ctx: { ...ctx, trustProject: ctx.trustProject && trusted(s) }, runCommands: args.runCommands && allowed(s), failOn: args.failOn });
      } catch (e) {
        out(`Warning: could not save the result: ${(e as Error).message}`);
        rows.push([CLIENT_LABELS[s.client], s.name, `not saved: ${(e as Error).message}`, ""]);
        continue;
      }
      if (o.status === "scanned") {
        rows.push([CLIENT_LABELS[s.client], s.name, o.result ?? "", o.findings ?? ""]);
        exit = Math.max(exit, o.exitCode ?? 0);
      } else rows.push([CLIENT_LABELS[s.client], s.name, `not scanned: ${o.reason}`, ""]);
    }
    out("");
    out(table(rows));
    out("\nResults are Mira Scan's own. Open the dashboard with: mira web");
    return exit;
  }
  out(`Error: unknown command "${args.cmd}"\n\n${HELP}`);
  return 2;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  main(argv).then((code) => {
    if (argv[0] === "mcp") {
      process.exitCode = code;
      return;
    }
    // A hook's stdout is its whole answer: flush it, then leave even if a background scan is still running.
    process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
  });
}
