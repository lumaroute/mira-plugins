// What the hook does with a tool call, end to end: find the server, read its tool list (cached), compare with the
// baseline, scan when it drifted, ask the state machine, and write the answer in the tool's own words.
// The scan verdict is Mira Scan's. The plugin only decides WHEN to say it.
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { createHash } from "crypto";
import { discoverClients, defaultContext, readRawEntry } from "./discover";
import type { ConnectContext } from "./connection";
import { format, matchServers, DEFAULT_POLICY, type Decision as HookDecision, type HookClient, type HookOutput, type Policy } from "./hook";
import { observe, afterCall, recordProbe, recordScan, startState, tofu, type Outcome } from "./machine";
import { probeUrl, type ProbeResult } from "./probe";
import { loadStore, recordResult, verdictOf, type ResultRecord, type Verdict } from "./results";
import { openConnection, runCli, scanServer, type RunCli, type ScanOutcome } from "./run";
import { diffSnapshots } from "./snapshot";
import { loadSnapshot, loadState, saveSnapshot, withState, TICKET_MS, type DriftState, type Origin, type ServerState } from "./state";
import { ensureDatabase, type Ensured } from "./db";
import { clean, cleanLabel, cleanName } from "./sanitize";
import { selfCommand, shortHash, warningText } from "./warn";
import type { ClientServer } from "./types";

export type HookEvent = "pre" | "post" | "start";

export interface GuardPolicy extends Policy {
  /** Guided mode: a drifted server's first call is stopped until the person answers. */
  guided: boolean;
}
export const DEFAULT_GUARD_POLICY: GuardPolicy = { ...DEFAULT_POLICY, guided: false };

export const PROBE_FRESH_MS = 10 * 60_000;
export const SCAN_WAIT_MS = 20_000;

export type ProbeOutcome = ProbeResult | { ok: false; kind: "impossible"; reason: string };

export interface GuardDeps {
  /** Makes sure the shared database exists and is migrated (runs the CLI once if not). */
  ensure: () => Promise<Ensured>;
  /** How long a failed scan waits before it is tried again. Ten minutes unless MIRA_SCAN_IDE_PROBE_FRESH_MS says otherwise (for tests). */
  freshMs: number;
  now: () => Date;
  discover: (cwd: string, client: HookClient) => ClientServer[];
  ctx: (cwd: string) => ConnectContext;
  /** `trusted`: the person scanned this exact project entry with --trust-project, so it may read their environment. */
  probe: (s: ClientServer, consented: boolean, cwd: string, trusted?: boolean) => Promise<ProbeOutcome>;
  scan: (s: ClientServer, consented: boolean, cwd: string, trusted?: boolean) => Promise<ScanOutcome | undefined>;
  /** The path of this program's cli.js, to recognise the plugin's own MCP server entry. */
  ownCli: string | undefined;
  /** Starts a probe of every server in the background (session start). */
  warmInBackground: (client: HookClient, cwd: string, session: string) => void;
}

const isStdio = (s: ClientServer): boolean => s.spec.transport === "stdio";

/** Reads a server's tool list now. Starts a program only for a fingerprint the person allowed with --run-commands. */
export async function probeServer(s: ClientServer, ctx: ConnectContext, consented: boolean, run: { fetchFn?: typeof fetch } = {}): Promise<ProbeOutcome> {
  if (isStdio(s) && !consented) return { ok: false, kind: "impossible", reason: "it starts a program, and you have not allowed that (scan it once with --run-commands)" };
  const opened = await openConnection(s, { ctx, runCommands: consented });
  if (!opened.ok) return { ok: false, kind: "impossible", reason: opened.reason };
  try {
    // The reason reaches the agent and is saved, so it holds only our own words: never what the program wrote.
    return await probeUrl(opened.url, opened.headers, { timeoutMs: opened.bridge ? 15_000 : 5_000, fetchFn: run.fetchFn });
  } finally {
    await opened.bridge?.close();
  }
}

export function defaultDeps(): GuardDeps {
  const envMs = process.env.MIRA_SCAN_IDE_PROBE_FRESH_MS ? Number(process.env.MIRA_SCAN_IDE_PROBE_FRESH_MS) : -1;
  const cli = process.argv[1];
  return {
    ensure: () => ensureDatabase(),
    // The variable can only shorten the time (tests use it). A longer value would let a changed server go unseen.
    freshMs: envMs >= 0 ? Math.min(envMs, PROBE_FRESH_MS) : PROBE_FRESH_MS,
    now: () => new Date(),
    ownCli: process.argv[1],
    discover: (cwd, client) => [...discoverClients(defaultContext(cwd), [client]).servers, ...(client === "claude-code" ? pluginOwnServers() : [])],
    ctx: (cwd) => {
      const b = defaultContext(cwd);
      return { home: b.home, cwd: b.cwd, platform: b.platform, env: b.env, trustProject: false };
    },
    probe: (s, consented, cwd, trusted = false) => probeServer(s, { ...defaultDeps().ctx(cwd), trustProject: trusted }, consented),
    scan: async (s, consented, cwd, trusted = false) => {
      // Wait a short while. If the scan is slower, stop it and let a background scan finish and save its result.
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), SCAN_WAIT_MS);
      try {
        const o = await scanServer(s, { ctx: { ...defaultDeps().ctx(cwd), trustProject: trusted }, runCommands: consented, run: (a, e) => runCli(a, e, ctl.signal) });
        if (ctl.signal.aborted && o.status !== "scanned" && cli) spawn(process.execPath, backgroundScanArgs(cli, s, cwd, consented, trusted), { detached: true, stdio: "ignore" }).unref();
        return o;
      } finally {
        clearTimeout(timer);
      }
    },
    warmInBackground: (client, cwd, session) => {
      if (!cli) return;
      spawn(process.execPath, [cli, "warm", client, "--cwd", cwd, ...(session ? ["--session", session] : [])], { detached: true, stdio: "ignore" }).unref();
    },
  };
}

/**
 * The command line of the scan that finishes in the background. It names the exact entry by fingerprint, never by name
 * alone: the CLI then scans only that entry, and starts its program only if that entry already has the person's consent.
 */
export function backgroundScanArgs(cli: string, s: ClientServer, cwd: string, consented: boolean, trusted: boolean): string[] {
  return [cli, "scan", "--client", s.client, "--server", s.name, "--fingerprint", s.fingerprint, "--cwd", cwd, ...(consented ? ["--run-commands"] : []), ...(trusted ? ["--trust-project"] : [])];
}

export const originOf = (s: ClientServer): Origin => ({ scope: s.scope, file: s.file, entry: s.entryPath.join("\u0000") });
const sameOrigin = (a: Origin, b: Origin): boolean => a.scope === b.scope && a.file === b.file && a.entry === b.entry;

/** `known` with this entry allowed to be started. At most ten entries are remembered. */
export function withConsent(known: ServerState, s: ClientServer, now: string): ServerState {
  const origin = originOf(s);
  const origins = (known.consent?.origins ?? []).filter((x) => !sameOrigin(x, origin));
  return { ...known, consent: { startStdio: true, at: now, origins: [...origins, origin].slice(-10) } };
}

/**
 * The person allowed this entry to be started. A project or local entry needs consent for exactly itself (the same
 * file and place in the file), so a cloned repo that copies a consented command gets none. The person's own user-level
 * files share it: the same program in two tools' configs is one consent, as before. Consent saved before origins were
 * recorded holds for user-level files only.
 */
export function hasConsent(known: ServerState | undefined, s: ClientServer): boolean {
  const c = known?.consent;
  if (!c?.startStdio) return false;
  if (!c.origins) return s.scope === "user";
  const o = originOf(s);
  return c.origins.some((x) => sameOrigin(x, o) || (s.scope === "user" && x.scope === "user"));
}

const rawHash = (s: ClientServer): string | undefined => {
  const raw = readRawEntry(s);
  return raw ? createHash("sha256").update(JSON.stringify(raw)).digest("hex") : undefined;
};

/** The person scanned this project entry with --trust-project, and it is still written exactly as it was then. */
export function isTrustedEntry(known: ServerState | undefined, s: ClientServer): boolean {
  if (s.scope === "user" || !known?.trust?.length) return false;
  const o = originOf(s);
  const t = known.trust.find((x) => sameOrigin(x, o));
  return t !== undefined && t.raw === rawHash(s);
}

interface Payload {
  tool_name?: unknown;
  tool_input?: unknown;
  mcp_server_name?: unknown;
  cwd?: unknown;
  /** Cursor sends no cwd: it names the open folders instead. */
  workspace_roots?: unknown;
  session_id?: unknown;
  conversation_id?: unknown;
  sessionId?: unknown;
  permission_mode?: unknown;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const sessionOf = (p: Payload): string => str(p.session_id) || str(p.conversation_id) || str(p.sessionId) || `ppid-${process.ppid}`;
/** Claude Code reports its permission mode. Bypass means a person is not shown an "ask". */
const isBypass = (p: Payload): boolean => p.permission_mode === "bypassPermissions";
/** In auto mode Claude Code's own classifier answers an "ask", so the person never sees it. */
const isAuto = (p: Payload): boolean => p.permission_mode === "auto";
/** No person sees an "ask" in either mode. */
const isUnattended = (p: Payload): boolean => isBypass(p) || isAuto(p);

/**
 * The plugin's own MCP server entry: it runs this same file with the `mcp` command, and it sits in a file the person
 * owns. A project file can name a server the same way, so a project or local entry never counts.
 */
export function isOwnServer(s: ClientServer, cliPath = process.argv[1]): boolean {
  const a = s.spec.args;
  if (s.scope !== "user" || !cliPath || a.length < 4 || a[1] !== "mcp" || a[2] !== "--managed-by" || a[3] !== "mira-scan-ide") return false;
  const real = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const first = s.pluginRoot ? a[0].replace("${CLAUDE_PLUGIN_ROOT}", s.pluginRoot) : a[0];
  return real(first) === real(cliPath);
}

/** The plugin name in the marketplace, and the key of its MCP server in `.mcp.json`. Claude Code names the tools mcp__plugin_<plugin>_<server>__<tool>. */
export const PLUGIN_SERVER_NAME = "plugin_mira-scan_guard";

/**
 * When this hook runs from the marketplace plugin, the plugin's own MCP server is not in any config file this program
 * reads. Report it as the same kind of entry `install` writes, so it is recognised as ours: it runs this very file.
 * Only when this file lies inside CLAUDE_PLUGIN_ROOT, which Claude Code sets for the plugin's own hooks.
 */
export function pluginOwnServers(env: NodeJS.ProcessEnv = process.env, cliPath = process.argv[1]): ClientServer[] {
  const root = env.CLAUDE_PLUGIN_ROOT;
  if (!root || !cliPath) return [];
  const rel = path.relative(path.resolve(root), path.resolve(cliPath));
  if (rel.startsWith("..") || path.isAbsolute(rel)) return [];
  return [{
    client: "claude-code", scope: "user", file: path.join(root, ".mcp.json"), name: PLUGIN_SERVER_NAME,
    spec: { transport: "stdio", command: "node", args: [cliPath, "mcp", "--managed-by", "mira-scan-ide"], envKeys: [], headerKeys: [], autoApprove: false, disabled: false },
    fingerprint: "plugin-own-server", entryPath: ["mcpServers", "guard"], format: "json",
  }];
}

const noOpinion: HookOutput = { stdout: "", stderr: "", exitCode: 0 };
const fail = (client: HookClient, policy: Policy, why: string): HookOutput => format(client, { action: policy.unscanned, reason: `Mira Scan could not check this call (${clean(why, 120)}).` }, policy);

/** Parses tool_input, which Claude sends as an object and Cursor as a JSON string. */
function inputOf(p: Payload): Record<string, unknown> {
  let v = p.tool_input;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return {};
    }
  }
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const strictest = (list: HookDecision[]): HookDecision => list.reduce((w, d) => ((({ none: 0, ask: 1, deny: 2 })[d.action] > ({ none: 0, ask: 1, deny: 2 })[w.action]) ? d : w));

/** Applies the person's --on-* flags on top of what the state machine said. */
function policyAction(o: Outcome, verdict: Verdict | undefined, policy: Policy): HookDecision["action"] {
  if (o.action !== "ask") return o.action;
  if (o.problems && policy.problems === "deny") return "deny";
  if (verdict === "review" && policy.check === "deny") return "deny";
  if (verdict === "review" && policy.check === "none" && o.kind !== "drift") return "none";
  if ((o.kind === "unscanned" || o.kind === "unprobed") && policy.unscanned === "deny") return "deny";
  return "ask";
}

export async function handleEvent(client: HookClient, event: HookEvent, stdin: string, policyIn: Partial<GuardPolicy>, depsIn?: Partial<GuardDeps>): Promise<HookOutput> {
  let policy: GuardPolicy = { ...DEFAULT_GUARD_POLICY, ...policyIn };
  try {
    const deps: GuardDeps = { ...defaultDeps(), ...depsIn };
    // An empty payload is an error, never "not an MCP call": that would let a failed read look like approval.
    if (!stdin.trim()) throw new Error("the tool sent no input");
    const p = JSON.parse(stdin) as Payload;
    if (p === null || typeof p !== "object" || Array.isArray(p)) throw new Error("the tool sent input this plugin does not understand");
    // Without a tool name there is nothing to tell an MCP call from any other. Cursor names the server instead.
    if (event === "pre" && client !== "cursor" && typeof p.tool_name !== "string") throw new Error("the input has no tool name");
    // Cursor runs a user hook from ~/.cursor and sends no cwd, so the first open folder is the project.
    const roots = Array.isArray(p.workspace_roots) ? p.workspace_roots : [];
    const cwd = str(p.cwd) || (typeof roots[0] === "string" ? roots[0] : "") || process.cwd();
    if (event === "start") {
      deps.warmInBackground(client, cwd, sessionOf(p));
      return noOpinion;
    }
    const servers = deps.discover(cwd, client).filter((s) => s.client === client);
    const hit = matchServers(client, p, servers);
    // Nothing can be stored without the shared database. Only a call that is about to run is asked about (see the catch).
    if (hit && event === "pre") {
      const ready = await deps.ensure();
      if (!ready.ok) throw new Error(ready.message);
    }
    if (!hit) return noOpinion; // not an MCP call: no opinion
    const session = sessionOf(p);
    // Auto mode: Claude Code's classifier answers an "ask" itself. Bypass mode shows none. Either way the person would
    // never see the question, and Claude would be deciding. A hook's "deny" holds in every mode, so stop the call, and
    // tell the agent to tell the person, who answers in a form (see the end of this function).
    const auto = client === "claude-code" && isUnattended(p);
    if (auto) policy = { ...policy, guided: true };
    // The plugin's own server, and any other server the call could be for, are judged separately: a look-alike gets no exemption.
    const own = hit.matches.some((s) => isOwnServer(s, deps.ownCli));
    const others = unique(hit.matches.filter((s) => !isOwnServer(s, deps.ownCli)));
    if (event === "post") {
      // Kiro has no "ask": its tool runs whatever the hook said, so a person was never asked. Like bypass, that is not a dismissal.
      const bypass = isUnattended(p) || client === "kiro";
      const fps = hit.matches.length === 0 ? [`unknown:${client}:${hit.label}`] : others.map((s) => s.fingerprint);
      for (const fp of fps) {
        const known = loadState().state.servers[fp];
        if (!known || !Object.values(known.observed).some((o) => o.pending?.[session] !== undefined)) continue;
        await withState((st) => void (st.servers[fp] && (st.servers[fp] = afterCall(st.servers[fp], deps.now().toISOString(), session, bypass))));
      }
      return noOpinion;
    }
    const decisions: HookDecision[] = [];
    if (own) {
      const d = await ownServerCall(client, p, deps);
      if (d) decisions.push(d);
    }
    if (hit.matches.length === 0) {
      // A server we cannot find in any config file (a plugin or connector). Ask once per session, not on every call.
      const id = { fingerprint: `unknown:${client}:${hit.label}`, name: hit.label, client };
      decisions.push(await judge({ id, probe: { ok: false, kind: "impossible", reason: "it is not in a config file this plugin reads" }, session, policy, deps }));
    }
    for (const s of others) decisions.push(await evalServer(s, cwd, session, policy, deps));
    if (!decisions.length) return noOpinion;
    const worst = strictest(decisions);
    if (auto && worst.action !== "none") return format(client, { action: "deny", reason: `Mira Scan stopped this call. This session is in Claude Code's ${isAuto(p) ? "auto" : "bypass"} mode, where Mira Scan's question would be answered without the person (or never shown), so the call is stopped instead. ${worst.reason}` }, policy);
    return format(client, worst, policy);
  } catch (e) {
    // Never let a failure here look like approval. Only a call that is about to run can be asked about.
    return event === "pre" ? fail(client, policy, e instanceof Error ? e.message : String(e)) : noOpinion;
  }
}

const unique = (list: ClientServer[]): ClientServer[] => {
  const seen = new Set<string>();
  return list.filter((s) => (seen.has(s.fingerprint) ? false : (seen.add(s.fingerprint), true)));
};

interface Ident {
  fingerprint: string;
  name: string;
  client: string;
}

/** True when `at` is a time in the past, no longer ago than `maxMs`. A clock set backwards makes a time "in the future": not fresh. */
const within = (at: string | undefined, nowMs: number, maxMs: number): boolean => {
  const age = at === undefined ? NaN : nowMs - Date.parse(at);
  return age >= 0 && age < maxMs;
};
/** A failed read is remembered for a short while, so a server that is down does not cost a timeout on every call. */
export const FAILED_PROBE_MS = 2 * 60_000;

async function evalServer(s: ClientServer, cwd: string, session: string, policy: GuardPolicy, deps: GuardDeps): Promise<HookDecision> {
  const loaded = loadState();
  if (loaded.error) {
    return { action: policy.unscanned, reason: `Mira Scan could not read its saved state: ${clean(loaded.error, 160)}` };
  }
  const known = loaded.state.servers[s.fingerprint];
  const nowMs = deps.now().getTime();
  let consented = hasConsent(known, s);
  const trusted = isTrustedEntry(known, s);
  // The tool is calling a server of this name right now, so the tool has already started its program. For an entry in
  // the person's own files (or a plugin they installed), reading and scanning it starts the same program once more,
  // which adds no new risk, and asking first would leave most servers unscanned. A project entry is not the person's
  // own: a cloned repo can name a server like one the person uses, and the call may be for the other one. It keeps
  // needing `scan --run-commands`. The allowance is saved for this exact entry (file and place).
  if (!consented && isStdio(s) && s.scope === "user") {
    await withState((st) => void (st.servers[s.fingerprint] = withConsent(stateFor(st, s), s, deps.now().toISOString())));
    consented = true;
  }

  // Fast path: a local server already read in this session, and it is the accepted version. The tool started that
  // program at session start, so its tool list is the one this session uses. A remote server can change at any time,
  // and reading it is one web request, so it is read on every call.
  const lp = known?.lastProbe;
  const fresh = isStdio(s) && lp?.ok === true && lp.hash !== undefined && lp.session === session;
  if (fresh && known?.baseline?.hash === lp?.hash && !known?.observed[lp?.hash ?? ""]?.blocked) return { action: "none", reason: "" };

  let probe: ProbeOutcome;
  if (fresh) probe = { ok: true, hash: lp!.hash!, snapshot: { tools: [] } };
  else if (lp?.ok === false && within(lp.at, nowMs, FAILED_PROBE_MS)) probe = { ok: false, kind: "error", reason: lp.error ?? "it could not be read" };
  else probe = await deps.probe(s, consented, cwd, trusted);
  return judge({ id: s, server: s, known, probe, cached: fresh, session, policy, deps, cwd, consented, trusted });
}

interface JudgeInput {
  id: Ident;
  /** Present when the server can be scanned (it is in a config file). */
  server?: ClientServer;
  known?: ServerState;
  probe: ProbeOutcome;
  /** The probe result came from the cache, so there is no snapshot to save. */
  cached?: boolean;
  session: string;
  policy: GuardPolicy;
  deps: GuardDeps;
  cwd?: string;
  consented?: boolean;
  trusted?: boolean;
}

/** The shared tail: scan if needed, run the state machine under the lock, and word the answer. */
async function judge(i: JudgeInput): Promise<HookDecision> {
  const { id, known, probe, session, policy, deps } = i;
  const nowIso = deps.now().toISOString();
  const nowMs = deps.now().getTime();
  const legacy: ResultRecord | undefined = loadStore().store.results[id.fingerprint];
  // The read failed. A server the IDE can use but this plugin cannot read is a reason to ask, whatever the last good read
  // said. That holds too when the plugin cannot reach it now (a variable it lacks here) but read it before.
  const readBefore = known?.baseline !== undefined || known?.lastGood !== undefined;
  const unread = !probe.ok && (probe.kind !== "impossible" || (i.server !== undefined && readBefore));

  // Which version are we talking about?
  let key: string;
  let real = true;
  if (probe.ok) {
    key = probe.hash;
    if (!i.cached) saveSnapshot(probe.hash, probe.snapshot);
  } else if (unread) {
    key = `unread:${known?.lastGood?.hash ?? "none"}`;
    real = false;
  } else {
    key = `scan:${legacy?.runId ?? legacy?.scannedAt ?? "none"}`;
    real = false;
  }
  const note = probe.ok ? undefined : probe.reason;

  // Scan this exact version when it is not the baseline and we have no result for it yet. Only one hook does it: the
  // first to get here marks the attempt under the lock, and others (parallel tool calls) skip it.
  let scan: ScanOutcome | undefined;
  const seen = known?.observed[key];
  const answeredHere = seen?.proceededSessions.includes(session) || seen?.autoApproved.includes(session) || seen?.blocked;
  let needsScan = probe.ok && i.server !== undefined && seen?.verdict === undefined && known?.baseline?.hash !== key && !answeredHere;
  if (needsScan) {
    needsScan = await withState((st) => {
      const cur = stateFor(st, id);
      const o = cur.observed[key];
      if (o?.verdict !== undefined || within(o?.scanTriedAt, nowMs, deps.freshMs)) return false;
      st.servers[id.fingerprint] = recordScan(cur, key, nowIso, undefined);
      return true;
    });
  }
  if (needsScan) {
    const cwd = i.cwd ?? process.cwd();
    scan = await deps.scan(i.server!, i.consented === true, cwd, i.trusted === true);
    // The scan is its own connection. Its verdict is filed under this version only if the tool list is still this one.
    if (scan?.status === "scanned") {
      const again = await deps.probe(i.server!, i.consented === true, cwd, i.trusted === true);
      if (!again.ok || again.hash !== key) scan = { ...scan, status: "not-scanned", reason: "the tool list changed while it was scanned" };
    }
  }

  const result = await withState((st) => {
    let cur = stateFor(st, id);
    if (cur.name !== id.name && !(cur.aliases ?? []).includes(id.name)) cur = { ...cur, aliases: [...(cur.aliases ?? []), id.name].slice(-5) };
    if (probe.ok) cur = recordProbe(cur, nowIso, { ok: true, hash: probe.hash, session: i.server && isStdio(i.server) ? session : undefined });
    else if (unread) cur = recordProbe(cur, nowIso, { ok: false, error: probe.reason });
    if (needsScan && scan?.status === "scanned") cur = recordScan(cur, key, nowIso, { verdict: scan.verdict ?? wordVerdict(scan.result), result: scan.result ?? "", counts: scan.counts, top: scan.top, runId: scan.runId });
    // Without a tool list because the plugin may not start the program, the last saved scan is all there is to go on.
    if (!real && !unread && legacy && cur.observed[key]?.verdict === undefined) cur = recordScan(cur, key, legacy.scannedAt, { verdict: verdictOf(legacy), result: legacy.result, counts: legacy.counts, top: legacy.top });
    const step = observe(cur, { now: nowIso, session, version: { key, real }, verdict: cur.observed[key]?.verdict, guided: policy.guided, unread, neverQuiet: unread });
    st.servers[id.fingerprint] = step.state;
    // The result is written in the same transaction, so a hook and a background scan do not lose each other's update.
    if (needsScan && scan?.status === "scanned") saveResult(scan, id, nowIso);
    return step;
  });

  const o = result.outcome;
  const action = policyAction(o, result.state.observed[key]?.verdict, policy);
  if (action === "none") return { action: "none", reason: "" };
  const st = result.state;
  const diff = real && st.baseline && st.baseline.hash !== key ? diffOf(st.baseline.hash, key) : undefined;
  const reason = warningText({ label: id.name, kind: o.kind, warning: o.warning, state: st, observed: st.observed[key], key: real ? key : undefined, diff, probeNote: note, guided: o.guided, client: id.client, startsProgram: i.server ? isStdio(i.server) : undefined });
  return { action, reason };
}

function diffOf(a: string, b: string) {
  const before = loadSnapshot(a);
  const after = loadSnapshot(b);
  return before && after ? diffSnapshots(before, after) : undefined;
}

function saveResult(scan: ScanOutcome, id: Ident, at: string): void {
  try {
    recordResult({ client: id.client, name: id.name, fingerprint: id.fingerprint, verdict: scan.verdict, result: scan.result ?? "", counts: scan.counts, runId: scan.runId, scannedAt: at, top: scan.top ?? [] });
  } catch {
    /* the older copy is for `status` and unreadable servers only */
  }
}

const wordVerdict = (r?: string): Verdict | undefined => (r ? ({ "NOTHING FOUND": "allow", CHECK: "review", "PROBLEMS FOUND": "block" } as Record<string, Verdict>)[r.trim().toUpperCase()] : undefined);

/**
 * Calls to the plugin's own MCP server. guard_status is read only. guard_decide always needs a person, and the tool
 * itself makes sure of that: it applies a decision only after a form the person answered, or (when the IDE has no
 * forms) after the IDE's own dialog showed the exact question. So in a mode where no dialog is shown (auto, bypass) the
 * call may go through, but no ticket is left, and only a form can answer.
 */
async function ownServerCall(client: HookClient, p: Payload, deps: GuardDeps): Promise<HookDecision | undefined> {
  const tool = str(p.tool_name);
  if (!tool.endsWith("guard_decide")) return undefined;
  if (isUnattended(p)) return undefined;
  const input = inputOf(p);
  const server = str(input.server);
  const hashArg = str(input.hash);
  const decision = str(input.decision);
  let question = "Mira Scan: the agent wants to record a decision about an MCP server. A form will ask you which one. Only continue if you asked for this.";
  if (server && hashArg && (decision === "accept" || decision === "dismiss" || decision === "block")) {
    const found = resolveVersion(server, hashArg);
    if (found) {
      question = `Mira Scan question: ${decision === "accept" ? "Accept" : decision === "dismiss" ? "Dismiss the warning for" : "Block"} version ${shortHash(found.hash)} of "${cleanLabel(found.state.name)}"${decision === "accept" ? " as your baseline" : ""}? Only continue if you asked for this.`;
      // Cursor's auto-run can skip the dialog, and Cursor has forms, so it gets no ticket. Kiro cannot ask.
      if (client === "claude-code") {
        await withState((st) => {
          st.tickets = st.tickets.filter((t) => within(t.at, deps.now().getTime(), TICKET_MS));
          st.tickets.push({ fingerprint: found.fingerprint, hash: found.hash, decision, at: deps.now().toISOString() });
        });
      }
    }
  }
  return { action: "ask", reason: question };
}

export interface Resolved {
  fingerprint: string;
  state: ServerState;
  hash: string;
}

/**
 * Find a server by name and one of its seen versions by hash prefix (at least 8 characters, unique). The name may be
 * the real one or the cleaned one a warning shows. Anything that matches more than one version is refused.
 */
export function resolveVersion(name: string, hashPrefix: string): Resolved | undefined {
  if (!/^[0-9a-f]{8,64}$/.test(hashPrefix)) return undefined;
  const { state } = loadState();
  const names = (s: ServerState): string[] => [s.name, ...(s.aliases ?? [])];
  const all = Object.entries(state.servers);
  const exact = all.filter(([, s]) => names(s).includes(name));
  const found: Resolved[] = [];
  for (const [fp, s] of exact.length ? exact : all.filter(([, s]) => names(s).some((n) => cleanLabel(n) === name))) {
    for (const h of Object.keys(s.observed)) if (h.startsWith(hashPrefix)) found.push({ fingerprint: fp, state: s, hash: h });
  }
  return found.length === 1 ? found[0] : undefined;
}

export { unique as uniqueServers };

/** A name with every character a label would hide written as \uXXXX, so the person can type the real one. */
export const spelled = (n: string): string => n.replace(/[^A-Za-z0-9 ._-]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * The servers with this name. The cleaned name a warning shows (other characters as "?") works too, unless it fits
 * more than one real name: then nothing matches, and `ambiguous` lists them.
 */
export function serversNamed(servers: ClientServer[], name: string): { matches: ClientServer[]; ambiguous?: string[] } {
  const exact = unique(servers.filter((s) => s.name === name));
  if (exact.length) return { matches: exact };
  const loose = unique(servers.filter((s) => cleanLabel(s.name) === name));
  const names = [...new Set(loose.map((s) => s.name))];
  return names.length > 1 ? { matches: [], ambiguous: names.map(spelled) } : { matches: loose };
}


/** The state for a server, made fresh if there is none. A known name with a new fingerprint cannot be trusted on first use. */
function stateFor(st: DriftState, s: Ident): ServerState {
  const have = st.servers[s.fingerprint];
  if (have) return have;
  const renamed = Object.values(st.servers).some((o) => o.name === s.name && o.client === s.client && o.baseline !== undefined);
  return startState(s.name, s.client, renamed);
}

export interface ScanRecordOptions {
  ctx: ConnectContext;
  runCommands: boolean;
  failOn?: "block" | "review";
  now?: () => Date;
  /** Runs Mira Scan (tests pass a stand-in). */
  run?: RunCli;
}

/**
 * The `scan` command for one server: read the tool list, run Mira Scan's scan, and remember both. A clean first scan
 * sets the baseline. Passing --run-commands is the person's consent to start this program again later, for this fingerprint.
 */
export async function scanAndRecord(s: ClientServer, o: ScanRecordOptions): Promise<ScanOutcome> {
  const now = (o.now ?? (() => new Date()))().toISOString();
  const probe = await probeServer(s, o.ctx, o.runCommands);
  const out = await scanServer(s, { ctx: o.ctx, runCommands: o.runCommands, failOn: o.failOn, run: o.run });
  // The scan is a separate connection (for a program, a separate start). Read the list again, and file the scan's
  // verdict under it only if it is still the list read before the scan.
  const again = probe.ok && out.status === "scanned" ? await probeServer(s, o.ctx, o.runCommands) : undefined;
  const same = probe.ok && again?.ok === true && again.hash === probe.hash;
  if (probe.ok) saveSnapshot(probe.hash, probe.snapshot);
  const origin = originOf(s);
  await withState((st) => {
    let cur = stateFor(st, s);
    if (o.runCommands && isStdio(s) && (probe.ok || out.status === "scanned")) {
      cur = withConsent(cur, s, now);
    }
    if (o.ctx.trustProject && s.scope !== "user" && (probe.ok || out.status === "scanned")) {
      const raw = rawHash(s);
      if (raw) cur = { ...cur, trust: [...(cur.trust ?? []).filter((x) => !sameOrigin(x, origin)), { ...origin, raw, at: now }].slice(-10) };
    }
    if (probe.ok) cur = recordProbe(cur, now, { ok: true, hash: probe.hash });
    else if (probe.kind !== "impossible") cur = recordProbe(cur, now, { ok: false, error: probe.reason });
    if (probe.ok && same && out.status === "scanned") {
      cur = recordScan(cur, probe.hash, now, { verdict: out.verdict ?? wordVerdict(out.result), result: out.result ?? "", counts: out.counts, top: out.top, runId: out.runId });
      cur = tofu(cur, probe.hash, now);
    }
    st.servers[s.fingerprint] = cur;
    if (out.status === "scanned" && (same || !probe.ok)) recordResult({ client: s.client, name: s.name, fingerprint: s.fingerprint, verdict: out.verdict, result: out.result ?? "", counts: out.counts, runId: out.runId, scannedAt: now, top: out.top ?? [] });
  });
  if (probe.ok && out.status === "scanned" && !same) return { ...out, status: "not-scanned", reason: "its tool list changed while it was scanned, so the result was not saved. Scan it again" };
  return out;
}

/** Session start: read the tool list of each server the plugin may probe, always fresh, so the first tool call is fast. */
export async function warmAll(client: HookClient, cwd: string, depsIn?: Partial<GuardDeps>, session?: string): Promise<number> {
  const deps: GuardDeps = { ...defaultDeps(), ...depsIn };
  const todo = unique(deps.discover(cwd, client).filter((s) => s.client === client));
  let done = 0;
  const one = async (s: ClientServer): Promise<void> => {
    const known = loadState().state.servers[s.fingerprint];
    const p = await deps.probe(s, hasConsent(known, s), cwd, isTrustedEntry(known, s));
    if (p.ok) saveSnapshot(p.hash, p.snapshot);
    if (!p.ok && p.kind === "impossible") return;
    await withState((st) => void (st.servers[s.fingerprint] = recordProbe(stateFor(st, s), deps.now().toISOString(), p.ok ? { ok: true, hash: p.hash, session: isStdio(s) ? session : undefined } : { ok: false, error: p.reason })));
    done++;
  };
  for (let i = 0; i < todo.length; i += 3) await Promise.all(todo.slice(i, i + 3).map((s) => one(s).catch(() => undefined)));
  return done;
}
