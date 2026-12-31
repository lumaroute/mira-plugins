import { afterEach, describe, expect, it } from "vitest";
import { baseEnv, sanitizedEnv, startBridge, type Bridge } from "./bridge";

// A tiny MCP server, as a child process: answers initialize, tools/list and ping over stdin/stdout.
const SERVER = `
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } }) + "\\n");
  else if (m.method === "tools/list") { console.error("listing"); process.stdout.write("not json, a log line\\n"); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo" }] } }) + "\\n"); }
  else if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { env: process.env.SECRET_FROM_ENTRY ?? null } }) + "\\n");
});
`;

let bridge: Bridge | undefined;
afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
});

const post = (b: Bridge, body: unknown, token: string | null = b.token) =>
  fetch(b.url, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

describe("startBridge", () => {
  it("listens on loopback only", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", SERVER], env: baseEnv() });
    expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  });

  it("relays requests to the program and answers with its reply; logs on stdout are ignored", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", SERVER], env: baseEnv() });
    const init = await post(bridge, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(init.status).toBe(200);
    expect((await init.json()).result.serverInfo.name).toBe("t");
    const list = await post(bridge, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await list.json()).result.tools).toEqual([{ name: "echo" }]);
    expect(bridge.stderrTail()).toContain("listing");
  });

  it("accepts a notification with 202 and no body", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", SERVER], env: baseEnv() });
    const r = await post(bridge, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(r.status).toBe(202);
  });

  it("refuses a request without the token, or with a wrong one", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", SERVER], env: baseEnv() });
    expect((await post(bridge, { jsonrpc: "2.0", id: 1, method: "ping" }, null)).status).toBe(401);
    expect((await post(bridge, { jsonrpc: "2.0", id: 1, method: "ping" }, "wrong")).status).toBe(401);
  });

  it("gives the program only the environment it was given", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", SERVER], env: { ...baseEnv(), SECRET_FROM_ENTRY: "entry-value" } });
    const r = await post(bridge, { jsonrpc: "2.0", id: 5, method: "anything" });
    expect((await r.json()).result.env).toBe("entry-value");
    expect(Object.keys(baseEnv({ AWS_SECRET_ACCESS_KEY: "x", PATH: "/bin" }))).toEqual(["PATH"]);
  });

  it("answers 502 once the program has exited, and reports why", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", "console.error('boom: missing API_KEY'); process.exit(3)"], env: baseEnv() });
    await new Promise((r) => setTimeout(r, 400));
    const r = await post(bridge, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(r.status).toBe(502);
    expect(bridge.exit()?.code).toBe(3);
    expect(bridge.stderrTail()).toContain("boom: missing API_KEY");
  });

  it("fails a waiting request when the program dies", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", "process.stdin.on('data',()=>process.exit(1))"], env: baseEnv() });
    const r = await post(bridge, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(r.status).toBe(502);
  });

  it("times out a program that never answers", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: baseEnv() }, { requestTimeoutMs: 200 });
    expect((await post(bridge, { jsonrpc: "2.0", id: 1, method: "initialize" })).status).toBe(504);
  });

  it("rejects bad input: batches, non-JSON, other paths and methods", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", SERVER], env: baseEnv() });
    expect((await post(bridge, [{ jsonrpc: "2.0", id: 1, method: "ping" }])).status).toBe(400);
    const bad = await fetch(bridge.url, { method: "POST", headers: { authorization: `Bearer ${bridge.token}` }, body: "{nope" });
    expect(bad.status).toBe(400);
    expect((await fetch(bridge.url.replace("/mcp", "/other"), { method: "POST", headers: { authorization: `Bearer ${bridge.token}` }, body: "{}" })).status).toBe(404);
    expect((await fetch(bridge.url, { headers: { authorization: `Bearer ${bridge.token}` } })).status).toBe(405);
  });

  it("stops the program and the listener on close", async () => {
    bridge = await startBridge({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: baseEnv() });
    const url = bridge.url;
    await bridge.close();
    expect(bridge.exit()).toBeDefined();
    await expect(fetch(url, { method: "POST", body: "{}" })).rejects.toThrow();
    bridge = undefined;
  });

  it("reports a program that cannot start", async () => {
    bridge = await startBridge({ command: "definitely-not-a-real-program-xyz", args: [], env: baseEnv() });
    await new Promise((r) => setTimeout(r, 300));
    expect(bridge.exit()).toBeDefined();
    expect(bridge.stderrTail()).toMatch(/ENOENT|not found/i);
  });
});

describe("sanitizedEnv", () => {
  it("drops credential-looking names and private-key values, keeps the rest", () => {
    const out = sanitizedEnv({ PATH: "/bin", HOME: "/h", GITHUB_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "s", DB_PASSWORD: "p", MY_API_KEY: "k", AUTH_HEADER: "a", FOO: "-----BEGIN RSA PRIVATE KEY-----\nabc", LANG: "C" });
    expect(Object.keys(out).sort()).toEqual(["HOME", "LANG", "PATH"]);
  });
});

describe("closing the bridge", () => {
  it("stops programs the command started too, not only the command", async () => {
    const { execFileSync } = await import("child_process");
    const mark = `${31000 + Math.floor(Math.random() * 900)}`;
    const b = await startBridge({ command: "sh", args: ["-c", `sleep ${mark} & exec sleep ${Number(mark) + 1}`], env: { PATH: process.env.PATH ?? "" } });
    await new Promise((r) => setTimeout(r, 200));
    const alive = () => { try { return execFileSync("pgrep", ["-f", `sleep ${mark}`]).toString().trim().length > 0; } catch { return false; } };
    expect(alive()).toBe(true);
    await b.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(alive()).toBe(false);
  }, 15_000);
});
