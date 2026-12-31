import { afterEach, describe, expect, it } from "vitest";
import { startFake, tool, type Fake } from "./fake-mcp.testkit";
import { probeUrl } from "./probe";

let fake: Fake | undefined;
afterEach(async () => void (await fake?.close(), (fake = undefined)));
const tools = () => [tool("b"), tool("a", "A tool", { annotations: { readOnlyHint: true } }), tool("c")];

describe("probeUrl", () => {
  it("reads the instructions and the tool list, and calls no tool", async () => {
    fake = await startFake({ tools: tools(), instructions: "Be nice" });
    const r = await probeUrl(fake.url, { Authorization: "Bearer k" });
    expect(r.ok && r.snapshot.instructions).toBe("Be nice");
    expect(r.ok && r.snapshot.tools.map((t) => t.name)).toEqual(["b", "a", "c"]);
    expect(fake.requests.map((x) => x.body?.method).filter(Boolean)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(fake.requests.every((x) => x.headers.authorization === "Bearer k")).toBe(true);
    expect(fake.requests.some((x) => x.body?.method === "tools/call")).toBe(false);
  });
  it("gives the same hash whether the list comes in one page or many, as JSON or as an event stream", async () => {
    fake = await startFake({ tools: tools() });
    const one = await probeUrl(fake.url, {});
    await fake.close();
    fake = await startFake({ tools: tools(), pageSize: 1, sse: true });
    const many = await probeUrl(fake.url, {});
    expect(one.ok && many.ok && one.hash === many.hash).toBe(true);
    expect(fake.requests.filter((x) => x.body?.method === "tools/list")).toHaveLength(3);
  });
  it("sends the session id and protocol version it was given, and ends the session", async () => {
    fake = await startFake({ tools: tools(), sessionId: "sess-1" });
    await probeUrl(fake.url, {});
    await new Promise((r) => setTimeout(r, 50));
    const list = fake.requests.find((x) => x.body?.method === "tools/list");
    expect(list?.headers["mcp-session-id"]).toBe("sess-1");
    expect(list?.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(fake.requests.some((x) => x.method === "DELETE")).toBe(true);
  });
  it("sees a change: a new hash for a changed description, an added tool, a flipped annotation", async () => {
    fake = await startFake({ tools: tools() });
    const h0 = await probeUrl(fake.url, {});
    fake.opts.tools[0].description = "changed";
    const h1 = await probeUrl(fake.url, {});
    fake.opts.tools.push(tool("d"));
    const h2 = await probeUrl(fake.url, {});
    (fake.opts.tools[1].annotations as Record<string, boolean>).readOnlyHint = false;
    const h3 = await probeUrl(fake.url, {});
    const hashes = [h0, h1, h2, h3].map((r) => (r.ok ? r.hash : "x"));
    expect(new Set(hashes).size).toBe(4);
  });
  it("sees a change in the server's instructions", async () => {
    fake = await startFake({ tools: tools(), instructions: "one" });
    const a = await probeUrl(fake.url, {});
    fake.opts.instructions = "two";
    const b = await probeUrl(fake.url, {});
    expect(a.ok && b.ok && a.hash !== b.hash).toBe(true);
  });
  it("treats 'method not found' for tools/list as an empty list", async () => {
    fake = await startFake({ tools: [], noToolsCode: -32601 });
    const r = await probeUrl(fake.url, {});
    expect(r.ok && r.snapshot.tools).toEqual([]);
  });
  it("reports sign-in, other HTTP errors, a dead address, a silent server and a looping cursor, each in its own words", async () => {
    fake = await startFake({ tools: tools(), status: 401 });
    expect(await probeUrl(fake.url, {})).toMatchObject({ ok: false, kind: "auth" });
    fake.opts.status = 500;
    expect(await probeUrl(fake.url, {})).toMatchObject({ ok: false, kind: "error", reason: "HTTP 500" });
    fake.opts.status = undefined;
    fake.opts.hang = true;
    expect(await probeUrl(fake.url, {}, { timeoutMs: 300 })).toMatchObject({ ok: false, kind: "timeout" });
    fake.opts.hang = false;
    fake.opts.loopCursor = true;
    expect(await probeUrl(fake.url, {})).toMatchObject({ ok: false, reason: expect.stringContaining("repeated") });
    const url = fake.url;
    await fake.close();
    fake = undefined;
    expect(await probeUrl(url, {})).toMatchObject({ ok: false, kind: "error", reason: expect.stringContaining("could not connect") });
  });
  it("times out a slow tool list", async () => {
    fake = await startFake({ tools: tools(), delayMs: 1500 });
    expect(await probeUrl(fake.url, {}, { timeoutMs: 400 })).toMatchObject({ ok: false, kind: "timeout" });
  });
  it("does not follow a redirect", async () => {
    const f = async () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
    const r = await probeUrl("http://example.invalid/mcp", {}, { fetchFn: (async (_u: unknown, init?: RequestInit) => (init?.redirect === "error" ? Promise.reject(new TypeError("redirect")) : f())) as typeof fetch });
    expect(r).toMatchObject({ ok: false, kind: "error" });
  });
  it("stops at too many pages", async () => {
    fake = await startFake({ tools: Array.from({ length: 20 }, (_, i) => tool(`t${i}`)), pageSize: 1 });
    expect(await probeUrl(fake.url, {}, { maxPages: 5 })).toMatchObject({ ok: false, reason: expect.stringContaining("too many pages") });
  });
});
