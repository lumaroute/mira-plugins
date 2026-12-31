// Recording a person's answer: accept, dismiss or block one version of one server. The terminal commands and the
// plugin's MCP tool both end here, so the rules live in one place.
import { decide as applyMachine, rollback, unblock, type Decision } from "./machine";
import { diffSnapshots } from "./snapshot";
import { loadSnapshot, loadState, withState, type ServerState } from "./state";
import { warningText } from "./warn";

export interface Target {
  fingerprint: string;
  state: ServerState;
  /** The version the answer is about: a snapshot hash, or a stand-in when the tool list could not be read. */
  key: string;
  real: boolean;
}

const HASH = /^[0-9a-f]{64}$/;

/** What a person is about to decide on: the current tool list's version if there is one, else the last scan. */
export function currentTarget(fingerprint: string): Target | undefined {
  const state = loadState().state.servers[fingerprint];
  if (!state) return undefined;
  const key = state.lastProbe?.ok && state.lastProbe.hash ? state.lastProbe.hash : state.lastGood?.hash;
  if (key) return { fingerprint, state, key, real: true };
  const pseudo = Object.keys(state.observed).find((k) => k.startsWith("unread:") || k.startsWith("scan:"));
  return pseudo ? { fingerprint, state, key: pseudo, real: false } : undefined;
}

/** The facts about a version, in words: for a form or a terminal prompt. Tool text is never in it. */
export function describe(t: Target): string {
  const { state } = t;
  const diff = t.real && state.baseline && state.baseline.hash !== t.key ? (() => {
    const a = loadSnapshot(state.baseline?.hash);
    const b = loadSnapshot(t.key);
    return a && b ? diffSnapshots(a, b) : undefined;
  })() : undefined;
  const kind = state.baseline ? "drift" : state.noTofu ? "fingerprint-changed" : t.real ? "no-baseline" : "unprobed";
  return warningText({ label: state.name, kind, warning: 1, state, observed: state.observed[t.key], key: t.real ? t.key : undefined, diff, bare: true });
}

export interface Applied {
  ok: boolean;
  message: string;
}

/** Record the decision. With `mustBeCurrent`, refuse if the server has been read again with a different tool list since. */
export async function applyDecision(fingerprint: string, key: string, decision: Decision | "unblock", now: Date, mustBeCurrent = true): Promise<Applied> {
  return withState((st) => {
    const cur = st.servers[fingerprint];
    if (!cur) return { ok: false, message: "That server is not known any more." };
    const real = HASH.test(key);
    if (mustBeCurrent && real && cur.lastProbe?.ok && cur.lastProbe.hash !== key) return { ok: false, message: "The server's tool list changed after the question was asked. Nothing was recorded. Ask again." };
    if (!cur.observed[key]) return { ok: false, message: "That version is not known any more. Nothing was recorded." };
    st.servers[fingerprint] = decision === "unblock" ? unblock(cur, key) : applyMachine(cur, key, real, decision, now.toISOString());
    return { ok: true, message: "Decision recorded." };
  });
}

export async function rollBack(fingerprint: string): Promise<Applied> {
  return withState((st) => {
    const cur = st.servers[fingerprint];
    const back = cur && rollback(cur);
    if (!cur || !back) return { ok: false, message: "There is no earlier baseline to go back to." };
    st.servers[fingerprint] = back;
    return { ok: true, message: `Baseline is back to the version accepted on ${back.baseline?.acceptedAt.slice(0, 10)}.` };
  });
}

export async function forget(fingerprint: string): Promise<void> {
  await withState((st) => void delete st.servers[fingerprint]);
}
