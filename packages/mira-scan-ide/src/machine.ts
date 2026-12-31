// When to warn. Pure functions: (state, event) give (new state, action). No clock, no disk, no network.
// The rules are the truth table in machine.test.ts. The plugin never judges a server: the scan verdict it uses is
// Mira Scan's own, copied from the scan.
import { newObserved, newServerState, type Baseline, type Observed, type ServerState } from "./state";
import type { Verdict } from "./results";

export type Kind =
  | "silent" // nothing to say
  | "first-use" // a clean first scan set the baseline
  | "drift" // the tool list is not the accepted one
  | "no-baseline" // never accepted, and the first scan was not clean (or has not run)
  | "fingerprint-changed" // a known name now runs something else
  | "unprobed" // the tool list could not be read now; going by the last scan only
  | "unscanned" // no scan, no tool list
  | "blocked";

export interface Outcome {
  action: "none" | "ask" | "deny";
  kind: Kind;
  /** 1 for the first time we ask about this version, 2 for the reminder. */
  warning: number;
  /** Which version the outcome is about. */
  key?: string;
  /** Guided mode turned this ask into a stop. */
  guided?: boolean;
  /** This version has findings of the worst kind, so it never goes quiet. */
  problems?: boolean;
}

export interface Version {
  /** The snapshot hash when the tool list was read. Otherwise a stand-in naming the last scan. */
  key: string;
  real: boolean;
}

export interface ObserveInput {
  now: string;
  session: string;
  version: Version;
  /** Scan verdict for exactly this version, when there is one. */
  verdict?: Verdict;
  /** Stop instead of ask, so the person answers before any use. */
  guided?: boolean;
  /** Ask in every session, however often the person went ahead. */
  neverQuiet?: boolean;
  /** The tool list could not be read, although the server may be in use: say so, whatever an older scan said. */
  unread?: boolean;
}

export const QUIET_AFTER = 2;

const clone = <T>(v: T): T => structuredClone(v);
const push = (list: string[], v: string): void => void (list.includes(v) || list.push(v));

export interface Step {
  state: ServerState;
  outcome: Outcome;
}

/** The server was seen with this version. Decide what the hook does and what to remember. */
export function observe(prev: ServerState, input: ObserveInput): Step {
  const s = clone(prev);
  const { key, real } = input.version;
  const o: Observed = (s.observed[key] ??= newObserved(input.now));
  o.lastSeen = input.now;
  const problems = (o.verdict ?? input.verdict) === "block";
  const out = (action: Outcome["action"], kind: Kind, warning = 0, extra: Partial<Outcome> = {}): Step => ({ state: s, outcome: { action, kind, warning, key, ...(problems ? { problems: true } : {}), ...extra } });

  if (o.blocked) return out("deny", "blocked");
  if (o.accepted) return out("none", "silent");

  let kind: Kind;
  const verdict = o.verdict ?? input.verdict;
  if (real && s.baseline) {
    if (s.baseline.hash === key) return out("none", "silent");
    kind = "drift";
  } else if (real) {
    if (!s.noTofu && verdict === "allow") {
      s.baseline = { hash: key, acceptedAt: input.now, how: "first-use-clean" };
      return out("none", "first-use");
    }
    kind = s.noTofu ? "fingerprint-changed" : "no-baseline";
  } else {
    if (verdict === "allow" && !input.unread) return out("none", "silent");
    kind = input.unread || verdict !== undefined ? "unprobed" : "unscanned";
  }

  // The person already went ahead in this session, or answered the question.
  if (o.proceededSessions.includes(input.session) || o.autoApproved.includes(input.session)) return out("none", "silent");
  const askedAt = o.pending?.[input.session];
  if (askedAt !== undefined && o.answeredAt && o.answeredAt > askedAt) {
    push(o.proceededSessions, input.session);
    delete o.pending![input.session];
    return out("none", "silent");
  }

  const neverQuiet = problems || input.neverQuiet || kind === "unscanned";
  const askedHere = o.askedSessions.includes(input.session);
  if (!askedHere && !neverQuiet && o.dismissed >= QUIET_AFTER) return out("none", "silent");

  // Ask. A second ask in the same session means the person declined, or did not run the tool.
  const warning = Math.min(o.dismissed + 1, QUIET_AFTER);
  if (!askedHere) push(o.askedSessions, input.session);
  (o.pending ??= {})[input.session] = input.now;
  const guided = !!input.guided && real && (kind === "drift" || kind === "no-baseline" || kind === "fingerprint-changed");
  return out(guided ? "deny" : "ask", kind, warning, guided ? { guided: true } : {});
}

/** The tool ran after we asked (or the IDE ran it without asking, in bypass mode). */
export function afterCall(prev: ServerState, now: string, session: string, bypass: boolean): ServerState {
  const s = clone(prev);
  for (const o of Object.values(s.observed)) {
    const askedAt = o.pending?.[session];
    if (askedAt === undefined) continue;
    const answered = o.answeredAt !== undefined && o.answeredAt > askedAt;
    if (bypass) push(o.autoApproved, session);
    else {
      push(o.proceededSessions, session);
      if (!answered) o.dismissed += 1;
    }
    delete o.pending![session];
    o.lastSeen = now;
  }
  return s;
}

export type Decision = "accept" | "dismiss" | "block";

/** A person's decision about one version. Every path ends here. */
export function decide(prev: ServerState, key: string, real: boolean, decision: Decision, now: string): ServerState {
  const s = clone(prev);
  const o: Observed = (s.observed[key] ??= newObserved(now));
  o.answeredAt = now;
  if (decision === "block") o.blocked = true;
  if (decision === "dismiss") o.dismissed += 1;
  if (decision === "accept") {
    o.blocked = false;
    if (real) {
      if (s.baseline && s.baseline.hash !== key) s.history = [s.baseline, ...s.history].slice(0, 5);
      s.baseline = { hash: key, acceptedAt: now, how: "person" };
      delete s.noTofu;
    } else o.accepted = true;
  }
  return s;
}

export function unblock(prev: ServerState, key: string): ServerState {
  const s = clone(prev);
  if (s.observed[key]) s.observed[key].blocked = false;
  return s;
}

/** Go back to the previous baseline. Returns undefined when there is none. */
export function rollback(prev: ServerState): ServerState | undefined {
  if (prev.history.length === 0) return undefined;
  const s = clone(prev);
  const [back, ...rest] = s.history as [Baseline, ...Baseline[]];
  s.baseline = back;
  s.history = rest;
  return s;
}

/** The first look at a server. `renamedFrom` is true when its name and client already had a baseline under another fingerprint. */
export function startState(name: string, client: string, renamedFrom: boolean): ServerState {
  const s = newServerState(name, client);
  if (renamedFrom) s.noTofu = true;
  return s;
}

/** Note the result of a scan that ran against exactly this version, or (with no result) that one was tried and gave none. */
export function recordScan(prev: ServerState, key: string, now: string, scan: { verdict?: Verdict; result: string; counts?: Observed["counts"]; top?: string[]; runId?: string } | undefined): ServerState {
  const s = clone(prev);
  const o: Observed = (s.observed[key] ??= newObserved(now));
  o.scanTriedAt = now;
  if (!scan) return s;
  o.verdict = scan.verdict;
  o.result = scan.result;
  o.counts = scan.counts;
  o.top = scan.top;
  o.runId = scan.runId;
  o.scannedAt = now;
  o.lastSeen = now;
  return s;
}

export function recordProbe(prev: ServerState, now: string, p: { ok: true; hash: string; session?: string } | { ok: false; error: string }): ServerState {
  const s = clone(prev);
  if (p.ok) {
    s.lastProbe = { at: now, ok: true, hash: p.hash, ...(p.session ? { session: p.session } : {}) };
    s.lastGood = { at: now, hash: p.hash };
    const o: Observed = (s.observed[p.hash] ??= newObserved(now));
    o.lastSeen = now;
  } else s.lastProbe = { at: now, ok: false, error: p.error };
  return s;
}

/** A clean first scan of a version nobody has accepted yet sets the baseline by itself (trust on first use). */
export function tofu(prev: ServerState, key: string, now: string): ServerState {
  if (prev.baseline || prev.noTofu || prev.observed[key]?.verdict !== "allow") return prev;
  const s = clone(prev);
  s.baseline = { hash: key, acceptedAt: now, how: "first-use-clean" };
  return s;
}
