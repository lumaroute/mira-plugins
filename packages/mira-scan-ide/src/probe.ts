// A light look at an MCP server: connect, read its instructions and its whole tool list, disconnect.
// It never calls a tool. It speaks Streamable HTTP, so a command or SSE/WebSocket server is reached through the
// same loopback bridge the scan uses (see run.ts `openConnection`).
import { hashSnapshot, toSnapshot, type Snapshot } from "./snapshot";
import { sseParser } from "./remote-bridge";

export type ProbeResult =
  | { ok: true; snapshot: Snapshot; hash: string }
  | { ok: false; kind: "auth" | "timeout" | "error"; reason: string };

export interface ProbeOptions {
  /** The whole probe, start to finish. */
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  maxPages?: number;
}

const PROTOCOL = "2025-06-18";
const MAX_BYTES = 8 * 1024 * 1024;

class Fail extends Error {
  constructor(public kind: "auth" | "timeout" | "error", message: string) {
    super(message);
  }
}

const codeOf = (e: { code?: unknown }): string => (Number.isInteger(e.code) ? ` (code ${e.code})` : "");

type Rpc = { id?: unknown; result?: Record<string, unknown>; error?: { code?: number; message?: string } };

export async function probeUrl(url: string, headers: Record<string, string>, opts: ProbeOptions = {}): Promise<ProbeResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 5000);
  let sessionId: string | undefined;
  let protocol: string | undefined;
  let next = 1;

  const base = (): Record<string, string> => ({
    ...headers,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    ...(protocol ? { "mcp-protocol-version": protocol } : {}),
  });

  async function post(body: unknown, wantId?: number): Promise<Rpc | undefined> {
    let res: Response;
    try {
      res = await fetchFn(url, { method: "POST", headers: base(), body: JSON.stringify(body), signal: ctl.signal, redirect: "error" });
    } catch (e) {
      if (ctl.signal.aborted) throw new Fail("timeout", "it did not answer in time");
      throw new Fail("error", `could not connect (${e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e)})`);
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      throw new Fail("auth", `it asked for sign-in (HTTP ${res.status})`);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Fail("error", `HTTP ${res.status}`);
    }
    sessionId ??= res.headers.get("mcp-session-id") ?? undefined;
    if (wantId === undefined) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!res.body) throw new Fail("error", "empty answer");
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let size = 0;
    let found: Rpc | undefined;
    const accept = (text: string): void => {
      try {
        const m = JSON.parse(text) as Rpc | Rpc[];
        for (const r of Array.isArray(m) ? m : [m]) if (r && r.id === wantId && (r.result !== undefined || r.error !== undefined)) found = r;
      } catch {
        /* not JSON: skip */
      }
    };
    const parse = type.includes("text/event-stream") ? sseParser((_event, data) => accept(data)) : undefined;
    let whole = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BYTES) throw new Fail("error", "its answer is too large");
        const chunk = dec.decode(value, { stream: true });
        if (parse) {
          parse(chunk);
          if (found) break;
        } else whole += chunk;
      }
    } catch (e) {
      if (e instanceof Fail) throw e;
      throw new Fail(ctl.signal.aborted ? "timeout" : "error", ctl.signal.aborted ? "it did not answer in time" : "the answer was cut off");
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    if (!parse) accept(whole);
    if (!found) throw new Fail("error", "it sent no answer to the request");
    return found;
  }

  const call = async (method: string, params: unknown): Promise<Rpc> => {
    const id = next++;
    const r = await post({ jsonrpc: "2.0", id, method, params }, id);
    return r as Rpc;
  };

  try {
    const init = await call("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "mira-scan-ide", version: "0.2.0" } });
    // Only fixed words and the error code: the server's own message could carry instructions to the agent.
    if (init.error || !init.result) throw new Fail("error", init.error ? `the server returned an error to initialize${codeOf(init.error)}` : "the server gave no result to initialize");
    protocol = typeof init.result.protocolVersion === "string" ? init.result.protocolVersion : PROTOCOL;
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    const instructions = init.result.instructions;
    const tools: unknown[] = [];
    {
      // Asked even when the server declares no tools: some clients ask anyway. "Method not found" means none.
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < (opts.maxPages ?? 50); page++) {
        const r = await call("tools/list", cursor ? { cursor } : {});
        if (r.error?.code === -32601 && page === 0) break;
        if (r.error) throw new Fail("error", `the server returned an error to tools/list${codeOf(r.error)}`);
        const list = r.result?.tools;
        if (!Array.isArray(list)) throw new Fail("error", "tools/list gave no list");
        tools.push(...list);
        const nc = r.result?.nextCursor;
        if (typeof nc !== "string" || nc === "") break;
        if (seen.has(nc)) throw new Fail("error", "tools/list repeated a page cursor");
        seen.add(nc);
        cursor = nc;
        if (page === (opts.maxPages ?? 50) - 1) throw new Fail("error", "tools/list has too many pages");
      }
    }
    const snapshot = toSnapshot(instructions, tools);
    return { ok: true, snapshot, hash: hashSnapshot(snapshot) };
  } catch (e) {
    if (e instanceof Fail) return { ok: false, kind: e.kind, reason: e.message };
    return { ok: false, kind: "error", reason: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
    if (sessionId) {
      // Best effort. A server that ignores it will time the session out itself.
      const c = new AbortController();
      setTimeout(() => c.abort(), 500).unref?.();
      fetchFn(url, { method: "DELETE", headers: base(), signal: c.signal, redirect: "error" }).then((r) => r.body?.cancel(), () => undefined);
    }
  }
}
