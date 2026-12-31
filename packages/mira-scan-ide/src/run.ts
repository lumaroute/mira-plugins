// Runs the `mira-scan` command. That is the whole of this file's job: build the arguments, pass the secrets in
// through the environment, run it, and hand back what it printed. It never reads the CLI's database and never
// decides what a result means.
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { startBridge, type Bridge } from "./bridge";
import { isIP } from "net";
import { addressKind, assertReachable, startRemoteBridge } from "./remote-bridge";
import { isTrusted, resolveConnection, type ConnectContext } from "./connection";
import { readRawEntry } from "./discover";
import { draftRemoteConfig } from "./draft";
import type { ClientServer } from "./types";
import { CLIENT_LABELS } from "./discover";
import { ideDir, linkServer } from "./db";
import { localScanEntry, onPath } from "./bootstrap";

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type RunCli = (args: string[], env: Record<string, string>, signal?: AbortSignal) => Promise<CliResult>;

/** Mira Scan: MIRA_SCAN_BIN, else `mira-scan` on the PATH, else the plugin's own copy. */
export function cliCommand(env: NodeJS.ProcessEnv = process.env): { command: string; prefix: string[] } {
  const bin = env.MIRA_SCAN_BIN;
  if (bin) return { command: bin, prefix: [] };
  if (onPath("mira-scan", env)) return { command: "mira-scan", prefix: [] };
  // A marketplace install keeps its own copy in the plugin's data folder (see bootstrap.ts).
  const local = localScanEntry(env);
  return local ? { command: process.execPath, prefix: [local] } : { command: "mira-scan", prefix: [] };
}

export const runCli: RunCli = (args, extraEnv, signal) =>
  new Promise((resolve) => {
    const { command, prefix } = cliCommand();
    const child = spawn(command, [...prefix, ...args], { env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"], shell: false, signal });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (e) => resolve(e.name === "AbortError" ? { exitCode: 124, stdout, stderr: "stopped: it took too long" } : { exitCode: 127, stdout, stderr: `could not run "${command}": ${e.message}. Is Mira Scan installed and on your PATH? (or set MIRA_SCAN_BIN)` }));
    child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });

export interface ScanOutcome {
  server: ClientServer;
  status: "scanned" | "not-scanned";
  /** Why not, in plain words. */
  reason?: string;
  /** What the CLI printed, unchanged. */
  output?: string;
  /** Lines copied out of the CLI's output for the summary table. Nothing is computed. */
  result?: string;
  /** Mira Scan's machine value, when it answered with --json. */
  verdict?: "allow" | "review" | "block";
  counts?: { critical: number; warning: number; info: number };
  /** A few "RULE-ID: message" lines copied from Mira Scan's findings. */
  top?: string[];
  findings?: string;
  runId?: string;
  exitCode?: number;
}

export interface ScanOptions {
  ctx: ConnectContext;
  /** Start programs from the IDE config. Without it only URL servers are scanned. */
  runCommands: boolean;
  /** Passed to `mira-scan scan --fail-on`. */
  failOn?: "block" | "review";
  /** Where drafted configs are written. */
  draftDir?: string;
  run?: RunCli;
  bridge?: typeof startBridge;
  remoteBridge?: typeof startRemoteBridge;
  onProgress?: (line: string) => void;
}

/** A URL whose host is this machine or a private-network address, written as an address or as localhost. */
export function isLocalUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
    return isIP(host) !== 0 && addressKind(host) !== "public";
  } catch {
    return false;
  }
}

const oneLine = (s: string, max = 200): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function scrub(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 6) out = out.split(s).join("***");
  return out;
}

/** Lines the CLI prints, copied as they are. Used only with an older Mira Scan that has no --json. */
function pick(output: string, prefix: string): string | undefined {
  const line = output.split("\n").find((l) => l.startsWith(prefix));
  return line ? line.slice(prefix.length).trim() : undefined;
}

const OLD_VERDICTS: Record<string, { verdict: "allow" | "review" | "block"; result: string }> = {
  ALLOW: { verdict: "allow", result: "NOTHING FOUND" },
  REVIEW: { verdict: "review", result: "CHECK" },
  BLOCK: { verdict: "block", result: "PROBLEMS FOUND" },
};

/** What `mira-scan scan --json` printed (schema version 1). Fields this plugin does not use are ignored. */
interface ScanJsonV1 {
  schemaVersion: number;
  status: "completed" | "failed";
  runId?: string | null;
  verdict?: "allow" | "review" | "block";
  result?: string;
  counts?: { critical: number; warning: number; info: number };
  findings?: Array<{ ruleId: string; severity: string; message: string }>;
  error?: string;
}

function parseScanJson(stdout: string): ScanJsonV1 | undefined {
  try {
    const doc = JSON.parse(stdout.trim()) as ScanJsonV1;
    return doc && typeof doc === "object" && typeof doc.schemaVersion === "number" && (doc.status === "completed" || doc.status === "failed") ? doc : undefined;
  } catch {
    return undefined;
  }
}

export interface Opened {
  ok: true;
  /** Where an MCP client can reach the server now: its own URL, or a loopback bridge in front of it. */
  url: string;
  headers: Record<string, string>;
  /** The bridge to close when done, if one was started. */
  bridge?: Bridge;
  /** Values that must never be printed. */
  secrets: string[];
  /** The URL handed out is the server's own, and it holds a value from the environment or a file. */
  urlSecret?: boolean;
}

/**
 * Turns an IDE entry into an address an MCP client can use: its own URL, or a loopback bridge that starts its command.
 * Shared by the scan and the tool-list probe. It starts programs only when `runCommands` is true.
 */
export async function openConnection(s: ClientServer, opts: Pick<ScanOptions, "ctx" | "runCommands" | "bridge" | "remoteBridge">): Promise<Opened | { ok: false; reason: string }> {
  const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
  if (s.spec.disabled) return no("it is switched off in the IDE's own config");
  const raw = readRawEntry(s);
  const conn = resolveConnection(s, opts.ctx, raw);
  if (!conn.ok) return no(conn.reason);
  const secrets: string[] = [];
  if (conn.kind === "remote" && conn.transport === "http") {
    // A project file must not be able to make this program probe services on the person's own computer or network.
    if (!isTrusted(s, opts.ctx)) {
      if (isLocalUrl(conn.url)) return no("it points at this computer or a private network, and this is a project file. Re-run with --trust-project if you wrote or reviewed it");
      // A name that resolves to a private address (for example 127.0.0.1.nip.io) is also local.
      try {
        await assertReachable(conn.url, false);
      } catch (e) {
        return no(oneLine(e instanceof Error ? e.message : String(e)));
      }
    }
    secrets.push(...Object.values(conn.headers), ...conn.urlSecrets);
    return { ok: true, url: conn.url, headers: conn.headers, secrets, urlSecret: conn.urlSecrets.length > 0 };
  }
  if (conn.kind === "remote") {
    // SSE or WebSocket: the scanner speaks Streamable HTTP, so reach the server through a local bridge. Its real URL
    // stays in memory: Mira Scan only sees the bridge's address.
    secrets.push(...Object.values(conn.headers), ...conn.urlSecrets);
    try {
      const bridge = await (opts.remoteBridge ?? startRemoteBridge)({ url: conn.url, kind: conn.transport === "ws" ? "ws" : "sse", headers: conn.headers, allowPrivate: isTrusted(s, opts.ctx) });
      return { ok: true, url: bridge.url, headers: { Authorization: `Bearer ${bridge.token}` }, bridge, secrets: [...secrets, bridge.token] };
    } catch (e) {
      return no(`could not open a bridge to it: ${oneLine(scrub(e instanceof Error ? e.message : String(e), secrets))}`);
    }
  }
  if (!opts.runCommands) return no(`it starts a program (${oneLine([conn.command, ...conn.args].join(" "), 90)}). Programs are only started when you pass --run-commands`);
  secrets.push(...Object.values(conn.env).filter((v) => v.length >= 6));
  try {
    const bridge = await (opts.bridge ?? startBridge)({ command: conn.command, args: conn.args, cwd: conn.cwd, env: conn.env });
    return { ok: true, url: bridge.url, headers: { Authorization: `Bearer ${bridge.token}` }, bridge, secrets: [...secrets, bridge.token] };
  } catch (e) {
    return no(`could not start it: ${oneLine(scrub(e instanceof Error ? e.message : String(e), secrets))}`);
  }
}

export const URL_SECRET = "its URL holds a value from an environment variable or a file, and Mira Scan would save that URL. Put the secret in a header instead";

export async function scanServer(s: ClientServer, opts: ScanOptions): Promise<ScanOutcome> {
  const run = opts.run ?? runCli;
  const no = (reason: string): ScanOutcome => ({ server: s, status: "not-scanned", reason });
  const opened = await openConnection(s, opts);
  if (!opened.ok) return no(opened.reason);
  // Mira Scan saves the URL it is given, and the draft is a file. A key in the URL would end up in both.
  if (opened.urlSecret) return no(URL_SECRET);
  const { url, headers, bridge, secrets } = opened;
  const local = bridge !== undefined || /^https?:\/\/(localhost|127\.|\[::1\])/i.test(url);

  const dir = opts.draftDir ?? defaultDraftDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${s.name} (${CLIENT_LABELS[s.client]})`;
  const draft = draftRemoteConfig(name, url, headers);
  const file = path.join(dir, `${s.fingerprint}.json`);
  // The draft holds no secret (see draft.ts), so it is kept: Mira Scan remembers where its config file is.
  fs.writeFileSync(file, JSON.stringify(draft.config, null, 2) + "\n", { mode: 0o600 });
  const env = draft.env;

  try {
    // First time: register. After that: update in place, which keeps the server's scan history.
    let applied = await run(["server", "apply", file], env);
    if (applied.exitCode !== 0 && /--replace|already/i.test(applied.stderr + applied.stdout)) applied = await run(["server", "apply", file, "--replace"], env);
    if (applied.exitCode !== 0) return no(`Mira Scan could not register it: ${oneLine(scrub(applied.stderr || applied.stdout, secrets))}`);
    // Mark the CLI's row as the plugin's own, so the dashboard can tell where the server came from.
    linkServer(name, { client: s.client, scope: s.scope, fingerprint: s.fingerprint });
    // The bridge (and a URL on this machine) is a loopback address. Mira Scan refuses those unless told to allow them.
    if (local) {
      const pol = await run(["server", "set-network-policy", name, "--allow-private-network"], env);
      if (pol.exitCode !== 0) return no(`Mira Scan would not allow the local address: ${oneLine(scrub(pol.stderr || pol.stdout, secrets))}`);
    }
    const args = ["scan", "--name", name, "--mode", "live", "--json", ...(opts.failOn ? ["--fail-on", opts.failOn] : []), ...(bridge ? ["--no-credential-probe"] : [])];
    let scan = await run(args, env);
    let doc = parseScanJson(scan.stdout);
    if (!doc && /unknown option.*--json/i.test(scan.stderr + scan.stdout)) {
      // An older mira-scan: ask again without --json and read its text lines.
      scan = await run(args.filter((a) => a !== "--json"), env);
    }
    if (doc && doc.schemaVersion > 1) return no(`this Mira Scan answers in a newer format (version ${doc.schemaVersion}) than this plugin reads`);
    if (doc?.status === "failed") {
      const why = bridge?.stderrTail() ? `the program wrote: ${oneLine(scrub(bridge.stderrTail(), secrets), 140)}` : oneLine(scrub(doc.error ?? "the scan failed", secrets));
      return { server: s, status: "not-scanned", reason: why, output: JSON.stringify(doc), exitCode: scan.exitCode };
    }
    if (doc?.status === "completed" && doc.result && doc.counts) {
      const c = doc.counts;
      return {
        server: s, status: "scanned", output: scrub(scan.stdout, secrets).trim(), result: doc.result, verdict: doc.verdict, counts: doc.counts,
        top: (doc.findings ?? []).filter((f) => f.severity !== "info").slice(0, 3).map((f) => scrub(`${f.ruleId}: ${oneLine(f.message, 110)}`, secrets)),
        findings: `${c.critical} critical, ${c.warning} warning, ${c.info} info`, runId: doc.runId ?? undefined, exitCode: scan.exitCode,
      };
    }
    const output = scrub(`${scan.stdout}${scan.stderr}`, secrets).trim();
    // Before "Result:", Mira Scan printed "Verdict: ALLOW|REVIEW|BLOCK" (sometimes with a note after it).
    const old = OLD_VERDICTS[(pick(output, "Verdict:") ?? "").split(/\s/)[0].toUpperCase()];
    const result = pick(output, "Result:") ?? old?.result;
    if (!result) {
      const tail = bridge?.stderrTail();
      const why = tail ? `the program wrote: ${oneLine(scrub(tail, secrets), 140)}` : oneLine(output.split("\n").slice(-2).join(" "));
      return { server: s, status: "not-scanned", reason: why || "Mira Scan gave no result", output, exitCode: scan.exitCode };
    }
    const runLine = output.match(/\(run ([0-9a-f-]{36})\)/);
    return { server: s, status: "scanned", output, result, ...(old ? { verdict: old.verdict } : {}), findings: pick(output, "Findings:"), runId: runLine?.[1], exitCode: scan.exitCode };
  } finally {
    await bridge?.close();
  }
}

export function defaultDraftDir(): string {
  return path.join(ideDir(), "drafts");
}
