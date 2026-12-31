// Lets the scan reach servers that do not speak Streamable HTTP: the older SSE transport and WebSocket.
//
// The bridge connects to the real server the way the IDE would (same URL, same headers) and offers it on
// 127.0.0.1 as Streamable HTTP, which is what `mira-scan` connects over. The scanner then sees the server's own
// answers. Nothing is added or removed on the way.
//
//   SSE:        GET the URL for an event stream. The first event, "endpoint", says where to POST. Replies arrive
//               on the stream as "message" events.
//   WebSocket:  one JSON-RPC message per frame, both ways.
import * as http from "http";
import { lookup } from "dns/promises";
import { isIP } from "net";
import { randomBytes, timingSafeEqual } from "crypto";
import type { AddressInfo } from "net";
import type { Bridge } from "./bridge";

export type RemoteKind = "sse" | "ws";

export interface RemoteBridgeOptions {
  url: string;
  /** Allow a loopback or private address. Link-local and cloud-metadata addresses are never allowed. */
  allowPrivate?: boolean;
  /** Test hook. */
  resolve?: (host: string) => Promise<string[]>;
  kind: RemoteKind;
  headers: Record<string, string>;
  requestTimeoutMs?: number;
  /** Test hooks. */
  fetchFn?: typeof fetch;
  WebSocketCtor?: typeof WebSocket;
}

const MAX_BODY = 4 * 1024 * 1024;

export type AddressKind = "public" | "loopback" | "private" | "link-local";

/** Classifies an IP address. IPv4-mapped IPv6 (::ffff:a.b.c.d) is read as the IPv4 address. */
export function addressKind(ip: string): AddressKind {
  const lower = ip.toLowerCase();
  const dotted = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  // The same address in hex: URL() writes ::ffff:127.0.0.1 as ::ffff:7f00:1.
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  const addr = dotted ? dotted[1] : hex ? [parseInt(hex[1], 16) >> 8, parseInt(hex[1], 16) & 255, parseInt(hex[2], 16) >> 8, parseInt(hex[2], 16) & 255].join(".") : lower;
  if (isIP(addr) === 4) {
    const [a, b] = addr.split(".").map(Number);
    if (a === 127) return "loopback";
    if (a === 169 && b === 254) return "link-local";
    if (a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return "private";
    return "public";
  }
  if (addr === "::1" || addr === "::") return "loopback";
  if (/^fe[89ab]/.test(addr)) return "link-local";
  if (/^f[cd]/.test(addr)) return addr.startsWith("fd00:ec2") ? "link-local" : "private"; // fd00:ec2::254 is the AWS metadata address
  return "public";
}

/** Throws a plain-words reason when the bridge must not connect to this address. */
export async function assertReachable(rawUrl: string, allowPrivate: boolean, resolve?: (h: string) => Promise<string[]>): Promise<void> {
  const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, "");
  const ips = isIP(host) ? [host] : await (resolve ? resolve(host) : lookup(host, { all: true }).then((r) => r.map((x) => x.address))).catch(() => []);
  for (const ip of ips) {
    const kind = addressKind(ip);
    if (kind === "link-local") throw new Error(`${host} is a link-local address (cloud metadata lives there), so it is never contacted`);
    if (kind !== "public" && !allowPrivate) throw new Error(`${host} is a ${kind} address, and this config is from a project file. Re-run with --trust-project if you wrote or reviewed it`);
  }
}

interface Upstream {
  send(line: string): Promise<void>;
  close(): void;
  /** Resolves once the upstream is ready to take messages. Rejects with a reason a person can read. */
  ready: Promise<void>;
}

/** Splits a text/event-stream body into events. */
export function sseParser(onEvent: (event: string, data: string) => void): (chunk: string) => void {
  let buf = "";
  let event = "message";
  let data: string[] = [];
  return (chunk) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.search(/\r\n|\n|\r/)) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + (buf.startsWith("\r\n", nl) ? 2 : 1));
      if (line === "") {
        if (data.length) onEvent(event, data.join("\n"));
        event = "message";
        data = [];
      } else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
  };
}

function connectSse(o: RemoteBridgeOptions, onMessage: (line: string) => void, onClose: (why: string) => void): Upstream {
  const doFetch = o.fetchFn ?? fetch;
  const abort = new AbortController();
  let endpoint: string | undefined;
  let resolveReady!: () => void;
  let rejectReady!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => ((resolveReady = res), (rejectReady = rej)));
  ready.catch(() => {});

  (async () => {
    try {
      const res = await doFetch(o.url, { headers: { ...o.headers, accept: "text/event-stream" }, signal: abort.signal, redirect: "manual" });
      if (res.status >= 300 && res.status < 400) throw new Error(`the server redirected the connection (HTTP ${res.status}), which is not followed`);
      if (!res.ok || !res.body) throw new Error(`the server answered HTTP ${res.status}${res.status === 401 || res.status === 403 ? " (it needs sign-in or a key)" : ""}`);
      const parse = sseParser((event, data) => {
        if (event === "endpoint") {
          endpoint = new URL(data, o.url).toString();
          // The advertised POST address must stay on the server we were pointed at.
          if (new URL(endpoint).origin !== new URL(o.url).origin) {
            rejectReady(new Error("the server named a different host to send messages to, so the scan stopped"));
            abort.abort();
            return;
          }
          resolveReady();
        } else if (event === "message") onMessage(data);
      });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parse(dec.decode(value, { stream: true }));
      }
      rejectReady(new Error("the server closed the stream before it sent an endpoint"));
      onClose("the server closed the event stream");
    } catch (e) {
      if (abort.signal.aborted) return;
      const msg = e instanceof Error ? e.message : String(e);
      rejectReady(new Error(msg));
      onClose(msg);
    }
  })();

  return {
    ready,
    async send(line) {
      await ready;
      const res = await doFetch(endpoint as string, { method: "POST", headers: { ...o.headers, "content-type": "application/json" }, body: line, signal: abort.signal, redirect: "manual" });
      if (!res.ok) throw new Error(`the server answered HTTP ${res.status} to a message`);
    },
    close: () => abort.abort(),
  };
}

function connectWs(o: RemoteBridgeOptions, onMessage: (line: string) => void, onClose: (why: string) => void): Upstream {
  const Ctor = (o.WebSocketCtor ?? WebSocket) as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket;
  const ws = new Ctor(o.url, { headers: o.headers });
  let resolveReady!: () => void;
  let rejectReady!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => ((resolveReady = res), (rejectReady = rej)));
  ready.catch(() => {});
  ws.onopen = () => resolveReady();
  ws.onmessage = (e: MessageEvent) => onMessage(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString("utf8"));
  ws.onerror = (e: Event) => {
    const msg = (e as ErrorEvent).message || "the WebSocket connection failed";
    rejectReady(new Error(msg));
  };
  ws.onclose = (e: CloseEvent) => {
    rejectReady(new Error("the WebSocket closed before it opened"));
    onClose(`the WebSocket closed (${e.code})`);
  };
  return {
    ready,
    async send(line) {
      await ready;
      ws.send(line);
    },
    close: () => ws.close(),
  };
}

function tokenOk(header: string | undefined, token: string): boolean {
  const want = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header ?? "");
  return want.length === got.length && timingSafeEqual(want, got);
}

export async function startRemoteBridge(o: RemoteBridgeOptions): Promise<Bridge> {
  await assertReachable(o.url, o.allowPrivate === true, o.resolve);
  const timeoutMs = o.requestTimeoutMs ?? 30_000;
  const token = randomBytes(24).toString("hex");
  const pending = new Map<string, { resolve: (body: string) => void; reject: (e: Error) => void }>();
  let closedWhy: string | undefined;
  let lastError = "";

  const failAll = (why: string): void => {
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
  };
  const onMessage = (data: string): void => {
    try {
      const msg = JSON.parse(data) as { id?: unknown; method?: unknown };
      if (msg.id !== undefined && msg.method === undefined) {
        const p = pending.get(JSON.stringify(msg.id));
        if (p) {
          pending.delete(JSON.stringify(msg.id));
          p.resolve(data);
        }
      }
    } catch {
      /* not JSON */
    }
  };
  const onClose = (why: string): void => {
    closedWhy = why;
    lastError = why;
    failAll(why);
  };
  const up = o.kind === "sse" ? connectSse(o, onMessage, onClose) : connectWs(o, onMessage, onClose);
  up.ready.catch((e: Error) => {
    lastError = e.message;
  });

  const server = http.createServer((req, res) => {
    const send = (status: number, body = "") => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    };
    if (!tokenOk(req.headers.authorization, token)) return send(401, JSON.stringify({ error: "unauthorized" }));
    if (req.url?.split("?")[0] !== "/mcp") return send(404);
    if (req.method === "DELETE") return send(200);
    if (req.method !== "POST") return send(405);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        send(413);
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (res.writableEnded) return;
      let msg: { id?: unknown; method?: unknown };
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(400, JSON.stringify({ error: "invalid JSON" }));
      }
      if (Array.isArray(msg) || typeof msg !== "object" || msg === null) return send(400, JSON.stringify({ error: "batches are not supported" }));
      if (closedWhy) return send(502, JSON.stringify({ error: closedWhy }));
      const line = JSON.stringify(msg);
      const isRequest = msg.method !== undefined && msg.id !== undefined;
      if (!isRequest) {
        up.send(line).then(() => send(202), (e: Error) => send(502, JSON.stringify({ error: e.message })));
        return;
      }
      const key = JSON.stringify(msg.id);
      const timer = setTimeout(() => {
        pending.delete(key);
        send(504, JSON.stringify({ error: "the server did not answer in time" }));
      }, timeoutMs);
      pending.set(key, {
        resolve: (body) => (clearTimeout(timer), send(200, body)),
        reject: (e) => (clearTimeout(timer), send(502, JSON.stringify({ error: e.message }))),
      });
      up.send(line).catch((e: Error) => {
        const p = pending.get(key);
        if (p) {
          pending.delete(key);
          p.reject(e);
        }
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    stderrTail: () => lastError,
    exit: () => (closedWhy ? { code: null, signal: null } : undefined),
    async close() {
      failAll("closed");
      up.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
