// The commands a person types to see and answer drift warnings: check, status, accept, dismiss, block, unblock,
// rollback, forget. Deciding commands need a real terminal, because an agent's shell has none.
import * as readline from "readline";
import { CLIENT_LABELS } from "./discover";
import type { ConnectContext } from "./connection";
import { dbPath } from "./db";
import { applyDecision, currentTarget, describe, forget, rollBack } from "./decisions";
import { hasConsent, probeServer, serversNamed, uniqueServers } from "./guard";
export { serversNamed };
import { recordProbe } from "./machine";
import { loadSnapshot, loadState, saveSnapshot, withState, type ServerState } from "./state";
import { diffSnapshots } from "./snapshot";
import { diffLines, selfCommand, shortHash } from "./warn";
import { clean, cleanLabel, cleanName } from "./sanitize";
import type { ClientServer } from "./types";

export interface Io {
  out: (s: string) => void;
  /** True when a person is typing at this terminal. */
  isTty: () => boolean;
  /** Read one line of typed input. */
  ask: (question: string) => Promise<string>;
  now: () => Date;
}

export function defaultIo(out: (s: string) => void): Io {
  return {
    out,
    now: () => new Date(),
    isTty: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ask: (q) =>
      new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(q, (a) => (resolve(a), rl.close()));
        rl.once("close", () => resolve(""));
      }),
  };
}

/** Prints why a name matched nothing. */
function noMatch(io: Io, name: string, ambiguous: string[] | undefined, hint: string): void {
  if (ambiguous) io.out(`Error: "${cleanLabel(name)}" fits more than one server: ${ambiguous.join(", ")}. Name one exactly (\\uXXXX stands for one character).`);
  else io.out(`Error: no server named "${cleanLabel(name)}".${hint}`);
}

const stateOf = (s: ClientServer): ServerState | undefined => loadState().state.servers[s.fingerprint];

function table(rows: string[][]): string {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]))).join("  ")).join("\n");
}

/** Read each server's tool list now and say how it compares with the baseline. Runs no scan. */
export async function checkCommand(servers: ClientServer[], ctx: ConnectContext, runCommands: boolean, io: Io): Promise<number> {
  const rows = [["TOOL", "SERVER", "TOOL LIST NOW"]];
  const details: string[] = [];
  for (const s of uniqueServers(servers)) {
    const label = [CLIENT_LABELS[s.client], cleanLabel(s.name)];
    const known = stateOf(s);
    const p = await probeServer(s, ctx, runCommands || hasConsent(known, s));
    if (!p.ok) {
      if (p.kind !== "impossible") await withState((st) => void (st.servers[s.fingerprint] = recordProbe(st.servers[s.fingerprint] ?? emptyFor(s), io.now().toISOString(), { ok: false, error: p.reason })));
      rows.push([...label, `could not read it: ${clean(p.reason, 120)}`]);
      continue;
    }
    saveSnapshot(p.hash, p.snapshot);
    const now = io.now().toISOString();
    await withState((st) => void (st.servers[s.fingerprint] = recordProbe(st.servers[s.fingerprint] ?? emptyFor(s), now, { ok: true, hash: p.hash })));
    const base = known?.baseline;
    if (!base) rows.push([...label, `read (${p.snapshot.tools.length} tools, version ${shortHash(p.hash)}). No accepted version yet: run "scan" or "accept"`]);
    else if (base.hash === p.hash) rows.push([...label, `matches the version accepted on ${base.acceptedAt.slice(0, 10)}`]);
    else {
      const before = loadSnapshot(base.hash);
      rows.push([...label, `DIFFERS from the version accepted on ${base.acceptedAt.slice(0, 10)}`]);
      details.push(`${cleanLabel(s.name)}:`, ...(before ? diffLines(diffSnapshots(before, p.snapshot)) : ["  (the earlier tool list is not stored)"]));
    }
  }
  io.out(table(rows));
  if (details.length) io.out(`\n${details.join("\n")}`);
  return 0;
}

const emptyFor = (s: ClientServer): ServerState => ({ name: s.name, client: s.client, history: [], observed: {}, probeWarnedSessions: [] });

export async function statusCommand(servers: ClientServer[], io: Io): Promise<number> {
  const { state, error } = loadState();
  if (error) io.out(`Warning: ${error}`);
  const rows = [["TOOL", "SERVER", "ACCEPTED VERSION", "LAST READ", "DECISIONS", "SCAN OF LAST READ"]];
  for (const s of uniqueServers(servers)) {
    const st = state.servers[s.fingerprint];
    const key = st?.lastProbe?.ok ? st.lastProbe.hash : st?.lastGood?.hash;
    const o = key ? st?.observed[key] : undefined;
    const accepted = st?.baseline ? `${st.baseline.acceptedAt.slice(0, 10)}${st.baseline.how === "first-use-clean" ? " (set automatically)" : ""}` : "none";
    const read = st?.lastProbe ? (st.lastProbe.ok ? `${st.lastProbe.at.slice(0, 10)}, ${st.baseline && key === st.baseline.hash ? "matches" : st.baseline ? "DIFFERS" : "no baseline"}` : `${st.lastProbe.at.slice(0, 10)}, failed`) : "never";
    const decisions = o ? [o.blocked ? "blocked" : "", o.dismissed ? `dismissed ${o.dismissed}x` : "", o.autoApproved.length ? `auto-approved ${o.autoApproved.length}x` : ""].filter(Boolean).join(", ") || "none" : "none";
    rows.push([CLIENT_LABELS[s.client], cleanLabel(s.name), accepted, read, decisions, o?.result ?? "not scanned"]);
  }
  io.out(table(rows));
  io.out(`\nState is kept in ${dbPath()}. A server whose command or URL changed is a new server here and needs "accept".`);
  return 0;
}

export type TerminalDecision = "accept" | "dismiss" | "block" | "unblock";

const WORDS: Record<TerminalDecision, string> = { accept: "accept this version as your baseline", dismiss: "dismiss the warning for this version", block: "block this version", unblock: "stop blocking this version" };

/** accept, dismiss, block or unblock, for each server with this name. Needs a person at a terminal and a typed confirmation. */
export async function decideCommand(what: TerminalDecision, name: string, servers: ClientServer[], ctx: ConnectContext, runCommands: boolean, io: Io): Promise<number> {
  if (!io.isTty()) {
    io.out(`Error: "${what}" needs a person at a terminal. It asks you to type a confirmation, and it has no option to skip that. Run it yourself in a terminal window.`);
    return 3;
  }
  const { matches, ambiguous } = serversNamed(servers, name);
  if (matches.length === 0) {
    noMatch(io, name, ambiguous, ` See "${selfCommand("status")}".`);
    return 1;
  }
  let code = 0;
  for (const s of matches) {
    // Look again, so the answer is about what the server serves now.
    const known = stateOf(s);
    const p = await probeServer(s, ctx, runCommands || hasConsent(known, s));
    if (p.ok) {
      saveSnapshot(p.hash, p.snapshot);
      await withState((st) => void (st.servers[s.fingerprint] = recordProbe(st.servers[s.fingerprint] ?? emptyFor(s), io.now().toISOString(), { ok: true, hash: p.hash })));
    } else io.out(`Note: could not read the tool list now (${clean(p.reason, 100)}). Using the last one read.`);
    const t = currentTarget(s.fingerprint);
    if (!t) {
      io.out(`${cleanLabel(s.name)} (${CLIENT_LABELS[s.client]}): nothing to decide yet. Run "${selfCommand("scan")}" first.`);
      code = 1;
      continue;
    }
    io.out(`\n${CLIENT_LABELS[s.client]}: ${describe(t)}`);
    const answer = (await io.ask(`\nType the server name (${cleanLabel(s.name)}) to ${WORDS[what]}, or press Enter to cancel: `)).trim();
    if (answer !== s.name && answer !== cleanLabel(s.name)) {
      io.out("Cancelled. Nothing was recorded.");
      continue;
    }
    const r = await applyDecision(s.fingerprint, t.key, what, io.now());
    io.out(r.ok ? `${cleanLabel(s.name)}: ${what} recorded for version ${shortHash(t.key)}.` : r.message);
    if (!r.ok) code = 1;
  }
  return code;
}

/** rollback and forget lower the plugin's protection, so they need a person too. */
export async function maintainCommand(what: "rollback" | "forget", name: string, servers: ClientServer[], io: Io): Promise<number> {
  if (!io.isTty()) {
    io.out(`Error: "${what}" needs a person at a terminal.`);
    return 3;
  }
  const { matches, ambiguous } = serversNamed(servers, name);
  if (matches.length === 0) {
    noMatch(io, name, ambiguous, "");
    return 1;
  }
  for (const s of matches) {
    const answer = (await io.ask(`Type the server name (${cleanLabel(s.name)}) to ${what === "rollback" ? "go back to the earlier baseline" : "forget everything saved about it"}: `)).trim();
    if (answer !== s.name && answer !== cleanLabel(s.name)) {
      io.out("Cancelled. Nothing was recorded.");
      continue;
    }
    if (what === "forget") {
      await forget(s.fingerprint);
      io.out(`${cleanLabel(s.name)}: forgotten.`);
    } else io.out(`${cleanLabel(s.name)}: ${(await rollBack(s.fingerprint)).message}`);
  }
  return 0;
}
