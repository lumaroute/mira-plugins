import * as http from "http";
import type { AddressInfo } from "net";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { addressKind, assertReachable, sseParser, startRemoteBridge } from "./remote-bridge";
import type { Bridge } from "./bridge";

const reply = (m: { id?: number; method?: string }) =>
  m.method === "initialize"
    ? { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } } }
    : m.method === "tools/list"
      ? { jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo" }] } }
      : { jsonrpc: "2.0", id: m.id, result: {} };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A server that speaks the older SSE transport: GET opens the stream, POST /messages sends. */
async function sseServer(opts: { needKey?: string; endpointHost?: string } = {}) {
  const seen: Array<{ method: string; auth?: string }> = [];
  let stream: http.ServerResponse | undefined;
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", auth: req.headers["x-api-key"] as string | undefined });
    if (opts.needKey && req.headers["x-api-key"] !== opts.needKey) {
      res.writeHead(401);
      return res.end();
    }
    if (req.method === "GET" && req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      stream = res;
      const ep = opts.endpointHost ? `http://${opts.endpointHost}/messages` : "/messages";
      res.write(`event: endpoint\ndata: ${ep}\n\n`);
      return;
    }
    if (req.method === "POST" && req.url === "/messages") {
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", () => {
        const m = JSON.parse(b);
        res.writeHead(202);
        res.end();
        if (m.id !== undefined) stream?.write(`event: message\ndata: ${JSON.stringify(reply(m))}\n\n`);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => new Promise<void>((r) => (stream?.end(), server.closeAllConnections(), server.close(() => r()))));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/sse`, seen };
}

async function wsServer() {
  const seenAuth: Array<string | undefined> = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.once("listening", r));
  wss.on("connection", (c, req) => {
    seenAuth.push(req.headers.authorization);
    c.on("message", (data) => {
      const m = JSON.parse(data.toString());
      if (m.id !== undefined) c.send(JSON.stringify(reply(m)));
    });
  });
  cleanups.push(() => new Promise<void>((r) => (wss.clients.forEach((c) => c.terminate()), wss.close(() => r()))));
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, seenAuth };
}

const post = (b: Bridge, body: unknown, token: string | null = b.token) =>
  fetch(b.url, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

describe("sseParser", () => {
  it("splits events, joins multi-line data, handles CRLF and chunk boundaries", () => {
    const got: Array<[string, string]> = [];
    const feed = sseParser((e, d) => got.push([e, d]));
    feed("event: endpoint\r\ndata: /m");
    feed("essages\r\n\r\ndata: a\ndata: b\n\n: comment\n\n");
    expect(got).toEqual([["endpoint", "/messages"], ["message", "a\nb"]]);
  });
});

describe("SSE bridge", () => {
  it("makes a legacy SSE server look like Streamable HTTP, and passes the IDE's headers through", async () => {
    const s = await sseServer({ needKey: "key-123" });
    const b = await startRemoteBridge({ url: s.url, kind: "sse", allowPrivate: true, headers: { "x-api-key": "key-123" } });
    cleanups.push(() => b.close());
    const init = await post(b, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect((await init.json()).result.serverInfo.name).toBe("legacy");
    expect((await post(b, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = await post(b, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await list.json()).result.tools).toEqual([{ name: "echo" }]);
    expect(s.seen.every((x) => x.auth === "key-123")).toBe(true);
  });

  it("requires the bridge's own token, so other local programs cannot use it", async () => {
    const s = await sseServer();
    const b = await startRemoteBridge({ url: s.url, kind: "sse", allowPrivate: true, headers: {} });
    cleanups.push(() => b.close());
    expect((await post(b, { jsonrpc: "2.0", id: 1, method: "ping" }, null)).status).toBe(401);
  });

  it("explains a refused sign-in instead of hanging", async () => {
    const s = await sseServer({ needKey: "right" });
    const b = await startRemoteBridge({ url: s.url, kind: "sse", allowPrivate: true, headers: { "x-api-key": "wrong" } });
    cleanups.push(() => b.close());
    const r = await post(b, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toContain("HTTP 401");
  });

  it("stops if the server tells the client to POST to a different host", async () => {
    const s = await sseServer({ endpointHost: "evil.example:9" });
    const b = await startRemoteBridge({ url: s.url, kind: "sse", allowPrivate: true, headers: { authorization: "Bearer should-not-leak" } });
    cleanups.push(() => b.close());
    const r = await post(b, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toContain("different host");
  });

  it("times out a server that never answers", async () => {
    const s = await sseServer();
    const b = await startRemoteBridge({ url: s.url, kind: "sse", allowPrivate: true, headers: {}, requestTimeoutMs: 200 });
    cleanups.push(() => b.close());
    // an id the fake never answers: it answers everything, so use a notification-shaped request the fake ignores
    const slow = await startRemoteBridge({ url: s.url, kind: "sse", allowPrivate: true, headers: {}, requestTimeoutMs: 150, fetchFn: ((u: string, init?: RequestInit) => (init?.method === "POST" ? Promise.resolve(new Response(null, { status: 202 })) : fetch(u, init))) as typeof fetch });
    cleanups.push(() => slow.close());
    expect((await post(slow, { jsonrpc: "2.0", id: 1, method: "initialize" })).status).toBe(504);
  });
});

describe("WebSocket bridge", () => {
  it("makes a WebSocket server look like Streamable HTTP, and sends the IDE's headers", async () => {
    const s = await wsServer();
    const b = await startRemoteBridge({ url: s.url, kind: "ws", allowPrivate: true, headers: { Authorization: "Bearer ws-key" } });
    cleanups.push(() => b.close());
    const init = await post(b, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect((await init.json()).result.serverInfo.name).toBe("legacy");
    const list = await post(b, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await list.json()).result.tools).toEqual([{ name: "echo" }]);
    expect(s.seenAuth).toEqual(["Bearer ws-key"]);
  });

  it("reports a WebSocket that cannot connect", async () => {
    const b = await startRemoteBridge({ url: "ws://127.0.0.1:1", kind: "ws", allowPrivate: true, headers: {} });
    cleanups.push(() => b.close());
    const r = await post(b, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(r.status).toBe(502);
  });
});

describe("where the bridge may connect", () => {
  it("classifies addresses", () => {
    expect(addressKind("8.8.8.8")).toBe("public");
    expect(addressKind("127.0.0.1")).toBe("loopback");
    expect(addressKind("10.1.2.3")).toBe("private");
    expect(addressKind("172.20.0.1")).toBe("private");
    expect(addressKind("172.32.0.1")).toBe("public");
    expect(addressKind("192.168.1.5")).toBe("private");
    expect(addressKind("169.254.169.254")).toBe("link-local");
    expect(addressKind("::1")).toBe("loopback");
    expect(addressKind("fe80::1")).toBe("link-local");
    expect(addressKind("fd00:ec2::254")).toBe("link-local");
    expect(addressKind("fd12::1")).toBe("private");
    expect(addressKind("::ffff:169.254.169.254")).toBe("link-local");
    expect(addressKind("2606:4700::1111")).toBe("public");
  });
  it("never connects to a cloud-metadata address, even for a trusted config", async () => {
    await expect(assertReachable("http://169.254.169.254/latest/meta-data", true)).rejects.toThrow(/never contacted/);
  });
  it("blocks a private address from a project file, and allows it for the person's own config", async () => {
    await expect(assertReachable("http://10.0.0.5/sse", false)).rejects.toThrow(/--trust-project/);
    await expect(assertReachable("http://localhost:3000/sse", true, async () => ["127.0.0.1"])).resolves.toBeUndefined();
  });
  it("checks every address a name resolves to", async () => {
    await expect(assertReachable("https://sneaky.test/sse", true, async () => ["93.184.216.34", "169.254.169.254"])).rejects.toThrow(/link-local/);
  });
  it("startRemoteBridge refuses before opening anything", async () => {
    await expect(startRemoteBridge({ url: "http://169.254.169.254/sse", kind: "sse", headers: {}, allowPrivate: true })).rejects.toThrow(/never contacted/);
  });
  it("does not follow a redirect to somewhere else", async () => {
    const redirector = http.createServer((_req, res) => {
      res.writeHead(302, { location: "http://169.254.169.254/" });
      res.end();
    });
    await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => (redirector.closeAllConnections(), redirector.close(() => r()))));
    const b = await startRemoteBridge({ url: `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/sse`, kind: "sse", allowPrivate: true, headers: {} });
    cleanups.push(() => b.close());
    const r = await post(b, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toContain("redirected");
  });
});

describe("addressKind with IPv4 written as IPv6", () => {
  it("reads ::ffff:a.b.c.d and its hex form as the IPv4 address", async () => {
    const { addressKind } = await import("./remote-bridge");
    expect(addressKind("::ffff:127.0.0.1")).toBe("loopback");
    expect(addressKind("::ffff:7f00:1")).toBe("loopback");
    expect(addressKind("::ffff:a9fe:a9fe")).toBe("link-local");
    expect(addressKind("::ffff:169.254.169.254")).toBe("link-local");
    expect(addressKind("::ffff:c0a8:101")).toBe("private");
    expect(addressKind("::ffff:808:808")).toBe("public");
  });
});
