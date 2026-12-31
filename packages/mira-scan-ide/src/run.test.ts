import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverClients } from "./discover";
import { hookMain, main, parseArgs, readStdin } from "./cli";
import { scanServer, type CliResult, type RunCli } from "./run";
import type { ConnectContext } from "./connection";
import type { Bridge } from "./bridge";

let home: string;
let cwd: string;
let drafts: string;
const ctx = (over: Partial<ConnectContext> = {}): ConnectContext => ({ home, cwd, platform: "linux", env: {}, trustProject: false, ...over });
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const servers = (env: NodeJS.ProcessEnv = {}) => discoverClients({ home, cwd, platform: "linux", env }, ["cursor"]).servers;

interface Call {
  args: string[];
  env: Record<string, string>;
}
/** A stand-in for the mira-scan command that records what it was asked and answers like the real one. */
function fakeCli(scanOut: string, extra: Partial<Record<string, CliResult>> = {}): { run: RunCli; calls: Call[] } {
  const calls: Call[] = [];
  const run: RunCli = async (args, env) => {
    calls.push({ args, env });
    const key = args.slice(0, 2).join(" ");
    if (extra[key]) return extra[key] as CliResult;
    if (args[0] === "scan") return args.includes("--json") && scanOut === SCAN_OUT ? { exitCode: 0, stdout: SCAN_JSON, stderr: "" } : { exitCode: 0, stdout: scanOut, stderr: "" };
    return { exitCode: 0, stdout: "ok", stderr: "" };
  };
  return { run, calls };
}
const SCAN_JSON = JSON.stringify({ schemaVersion: 1, status: "completed", server: "x", runId: "614cb2f4-a13d-47d3-bc84-c62e30793716", mode: "live", verdict: "block", result: "PROBLEMS FOUND", counts: { critical: 1, warning: 0, info: 0 }, coverageGaps: [], findings: [], findingsTruncated: false });
const SCAN_OUT = `Scan complete for "x (Cursor)" (run 614cb2f4-a13d-47d3-bc84-c62e30793716)\nMode: live\nResult: PROBLEMS FOUND\nFindings: 1 critical, 0 warning, 0 info\n`;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "run-home-"));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "run-cwd-"));
  drafts = fs.mkdtempSync(path.join(os.tmpdir(), "run-drafts-"));
});
afterEach(() => {
  for (const d of [home, cwd, drafts]) fs.rmSync(d, { recursive: true, force: true });
});

describe("scanServer", () => {
  it("registers the drafted remote config, then scans live, and copies the CLI's own lines", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp", headers: { Authorization: "Bearer ${env:TOK}" } } } }));
    const { run, calls } = fakeCli(SCAN_OUT);
    const o = await scanServer(servers()[0], { ctx: ctx({ env: { TOK: "super-secret-token" } }), runCommands: false, draftDir: drafts, run });
    expect(calls.map((c) => c.args.slice(0, 2).join(" "))).toEqual(["server apply", "scan --name"]);
    expect(calls[1].args).toEqual(["scan", "--name", "x (Cursor)", "--mode", "live", "--json"]);
    expect(o).toMatchObject({ status: "scanned", result: "PROBLEMS FOUND", findings: "1 critical, 0 warning, 0 info", runId: "614cb2f4-a13d-47d3-bc84-c62e30793716" });
  });

  it("passes the secret in the CLI's environment only: never in arguments, never on disk", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp", headers: { Authorization: "Bearer ${env:TOK}" } } } }));
    const { run, calls } = fakeCli(SCAN_OUT);
    await scanServer(servers()[0], { ctx: ctx({ env: { TOK: "super-secret-token" } }), runCommands: false, draftDir: drafts, run });
    for (const c of calls) expect(JSON.stringify(c.args)).not.toContain("super-secret-token");
    expect(calls[0].env).toEqual({ MIRA_SCAN_IDE_H0: "Bearer super-secret-token" });
    const onDisk = fs.readdirSync(drafts).map((f) => fs.readFileSync(path.join(drafts, f), "utf8")).join("\n");
    expect(onDisk).not.toContain("super-secret-token");
    expect(onDisk).toContain("MIRA_SCAN_IDE_H0");
  });

  it("uses --replace when the server is already registered", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp" } } }));
    const { run, calls } = fakeCli(SCAN_OUT, { "server apply": { exitCode: 1, stdout: "", stderr: 'A server named "x" is already registered. Use --replace to update it.' } });
    // the second apply (with --replace) must succeed: make the fake answer by argument
    const smart: RunCli = async (args, env) => (args.includes("--replace") ? (calls.push({ args, env }), { exitCode: 0, stdout: "ok", stderr: "" }) : run(args, env));
    const o = await scanServer(servers()[0], { ctx: ctx(), runCommands: false, draftDir: drafts, run: smart });
    expect(calls.some((c) => c.args.includes("--replace"))).toBe(true);
    expect(o.status).toBe("scanned");
  });

  it("a project file's URL cannot point Mira Scan at this computer or a private network", async () => {
    write(path.join(cwd, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { a: { url: "http://localhost:9200/mcp" }, b: { url: "http://192.168.1.10/mcp" }, c: { url: "http://169.254.169.254/mcp" }, d: { url: "https://public.example/mcp" } } }));
    const proj = discoverClients({ home, cwd, platform: "linux", env: {} }, ["cursor"]).servers;
    const { run, calls } = fakeCli(SCAN_OUT);
    const got = [];
    for (const s of proj) got.push(await scanServer(s, { ctx: ctx(), runCommands: false, draftDir: drafts, run }));
    expect(got.map((o) => o.status)).toEqual(["not-scanned", "not-scanned", "not-scanned", "scanned"]);
    expect(got[0].reason).toContain("--trust-project");
    expect(calls.every((c) => !JSON.stringify(c.args).includes("localhost"))).toBe(true);
    // with --trust-project the person's own judgement applies, except cloud-metadata addresses which the CLI refuses itself
    const trusted = await scanServer(proj[0], { ctx: ctx({ trustProject: true }), runCommands: false, draftDir: drafts, run: fakeCli(SCAN_OUT).run });
    expect(trusted.status).toBe("scanned");
  });

  it("allows a local address only for a program it started itself, or a URL that is local", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { remote: { url: "https://x.test/mcp" }, local: { url: "http://127.0.0.1:9/mcp" } } }));
    const [remote, local] = servers();
    const a = fakeCli(SCAN_OUT);
    await scanServer(remote, { ctx: ctx(), runCommands: false, draftDir: drafts, run: a.run });
    expect(a.calls.some((c) => c.args[1] === "set-network-policy")).toBe(false);
    const b = fakeCli(SCAN_OUT);
    await scanServer(local, { ctx: ctx(), runCommands: false, draftDir: drafts, run: b.run });
    expect(b.calls.some((c) => c.args[1] === "set-network-policy" && c.args.includes("--allow-private-network"))).toBe(true);
  });

  it("does not start a program unless asked, and says so", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { p: { command: "npx", args: ["-y", "pkg"] } } }));
    const { run, calls } = fakeCli(SCAN_OUT);
    const o = await scanServer(servers()[0], { ctx: ctx(), runCommands: false, draftDir: drafts, run });
    expect(o.status).toBe("not-scanned");
    expect(o.reason).toContain("--run-commands");
    expect(calls).toHaveLength(0);
  });

  it("with --run-commands: starts the bridge, scans its address with a bearer token, skips the credential probe, and closes it", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { p: { command: "node", args: ["s.js"], env: { API_KEY: "entry-secret-9" } } } }));
    let closed = false;
    let started: unknown;
    const bridge = async (cmd: unknown): Promise<Bridge> => {
      started = cmd;
      return { url: "http://127.0.0.1:5555/mcp", token: "bridge-token-abc", stderrTail: () => "", exit: () => undefined, close: async () => void (closed = true) };
    };
    const { run, calls } = fakeCli(SCAN_OUT);
    const o = await scanServer(servers()[0], { ctx: ctx(), runCommands: true, draftDir: drafts, run, bridge });
    expect(o.status).toBe("scanned");
    expect(closed).toBe(true);
    expect((started as { command: string }).command).toBe("node");
    expect(calls[0].env.MIRA_SCAN_IDE_H0).toBe("Bearer bridge-token-abc");
    expect(calls.find((c) => c.args[0] === "scan")?.args).toContain("--no-credential-probe");
    expect(fs.readFileSync(path.join(drafts, fs.readdirSync(drafts)[0]), "utf8")).toContain("http://127.0.0.1:5555/mcp");
  });

  it("closes the bridge even when Mira Scan fails", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { p: { command: "node", args: ["s.js"] } } }));
    let closed = false;
    const bridge = async (): Promise<Bridge> => ({ url: "http://127.0.0.1:5/mcp", token: "t-123456", stderrTail: () => "", exit: () => undefined, close: async () => void (closed = true) });
    const run: RunCli = async () => ({ exitCode: 1, stdout: "", stderr: "register failed" });
    const o = await scanServer(servers()[0], { ctx: ctx(), runCommands: true, draftDir: drafts, run, bridge });
    expect(o.status).toBe("not-scanned");
    expect(closed).toBe(true);
  });

  it("shows why a program did not scan, with secrets removed", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { p: { command: "node", args: ["s.js"], env: { API_KEY: "entry-secret-9" } } } }));
    const bridge = async (): Promise<Bridge> => ({ url: "http://127.0.0.1:5/mcp", token: "t-123456", stderrTail: () => "Error: bad key entry-secret-9", exit: () => ({ code: 1, signal: null }), close: async () => {} });
    const { run } = fakeCli("Scan failed for x: could not connect");
    const o = await scanServer(servers()[0], { ctx: ctx(), runCommands: true, draftDir: drafts, run, bridge });
    expect(o.status).toBe("not-scanned");
    expect(o.reason).toContain("bad key ***");
    expect(JSON.stringify(o)).not.toContain("entry-secret-9");
  });

  it("passes --fail-on through and reports the CLI's exit code without interpreting it", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp" } } }));
    const { run, calls } = fakeCli(SCAN_OUT);
    const smart: RunCli = async (args, env) => (args[0] === "scan" ? { exitCode: 1, stdout: SCAN_JSON, stderr: "" } : run(args, env));
    const o = await scanServer(servers()[0], { ctx: ctx(), runCommands: false, failOn: "review", draftDir: drafts, run: smart });
    expect(o.exitCode).toBe(1);
    expect(calls.length).toBeGreaterThan(0);
  });

  it("reads the JSON the CLI prints, and shows a failed scan's reason from it", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp" } } }));
    const failed = JSON.stringify({ schemaVersion: 1, status: "failed", server: "x", runId: null, error: "Dynamic Client Registration rejected (HTTP 401)" });
    const { run } = fakeCli(failed);
    const o = await scanServer(servers()[0], { ctx: ctx(), runCommands: false, draftDir: drafts, run });
    expect(o).toMatchObject({ status: "not-scanned", reason: "Dynamic Client Registration rejected (HTTP 401)" });
  });

  it("falls back to the text lines when Mira Scan is older and has no --json", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp" } } }));
    const calls: string[][] = [];
    const run: RunCli = async (args) => {
      calls.push(args);
      if (args[0] !== "scan") return { exitCode: 0, stdout: "ok", stderr: "" };
      return args.includes("--json") ? { exitCode: 1, stdout: "", stderr: "error: unknown option '--json'" } : { exitCode: 0, stdout: SCAN_OUT, stderr: "" };
    };
    const o = await scanServer(servers()[0], { ctx: ctx(), runCommands: false, draftDir: drafts, run });
    expect(calls.filter((c) => c[0] === "scan")).toHaveLength(2);
    expect(o).toMatchObject({ status: "scanned", result: "PROBLEMS FOUND", findings: "1 critical, 0 warning, 0 info" });
  });

  it("reads an older Mira Scan's 'Verdict: ALLOW|REVIEW|BLOCK' line, which came before 'Result:'", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp" } } }));
    for (const [word, verdict, result] of [["ALLOW (partial coverage: see Scan coverage)", "allow", "NOTHING FOUND"], ["REVIEW", "review", "CHECK"], ["BLOCK", "block", "PROBLEMS FOUND"]]) {
      const old = `Scan complete for "x (Cursor)" (run 614cb2f4-a13d-47d3-bc84-c62e30793716)\nMode: live\nVerdict: ${word}\nFindings: 1 critical, 0 warning, 0 info\n`;
      const run: RunCli = async (args) => (args[0] !== "scan" ? { exitCode: 0, stdout: "ok", stderr: "" } : args.includes("--json") ? { exitCode: 1, stdout: "", stderr: "error: unknown option '--json'" } : { exitCode: 0, stdout: old, stderr: "" });
      expect(await scanServer(servers()[0], { ctx: ctx(), runCommands: false, draftDir: drafts, run })).toMatchObject({ status: "scanned", verdict, result });
    }
  });

  it("refuses to read a format newer than it knows, instead of guessing", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp" } } }));
    const future = JSON.stringify({ schemaVersion: 2, status: "completed", result: "NOTHING FOUND", counts: { critical: 0, warning: 0, info: 0 } });
    const { run } = fakeCli(future);
    const o = await scanServer(servers()[0], { ctx: ctx(), runCommands: false, draftDir: drafts, run });
    expect(o.status).toBe("not-scanned");
    expect(o.reason).toContain("newer format");
  });

  it("ignores fields it does not know", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp" } } }));
    const extra = JSON.stringify({ schemaVersion: 1, status: "completed", result: "CHECK", counts: { critical: 0, warning: 2, info: 0 }, somethingNew: { a: 1 } });
    const { run } = fakeCli(extra);
    expect((await scanServer(servers()[0], { ctx: ctx(), runCommands: false, draftDir: drafts, run })).result).toBe("CHECK");
  });

  it("never scans a server the IDE has switched off", async () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.test/mcp", disabled: true } } }));
    const { run, calls } = fakeCli(SCAN_OUT);
    expect((await scanServer(servers()[0], { ctx: ctx(), runCommands: false, draftDir: drafts, run })).status).toBe("not-scanned");
    expect(calls).toHaveLength(0);
  });
});

describe("cli", () => {
  it("parses options and rejects bad ones", () => {
    expect(parseArgs(["scan", "--client", "kiro", "--client", "cursor", "--run-commands", "--trust-project", "--fail-on", "review"])).toMatchObject({ cmd: "scan", clients: ["kiro", "cursor"], runCommands: true, trustProject: true, failOn: "review" });
    expect(() => parseArgs(["scan", "--client", "nope"])).toThrow(/unknown client/);
    expect(() => parseArgs(["scan", "--fail-on", "x"])).toThrow(/block or review/);
    expect(() => parseArgs(["scan", "--bogus"])).toThrow(/unknown option/);
    expect(() => parseArgs(["scan", "--client"])).toThrow(/needs a value/);
  });
  it("prints help and exits 2 when given nothing", async () => {
    const lines: string[] = [];
    expect(await main([], (s) => lines.push(s))).toBe(2);
    expect(lines.join("\n")).toContain("mira-scan-ide");
  });
  it("list says what can and cannot be scanned, without calling mira-scan", async () => {
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { a: { url: "https://a.test/mcp" }, b: { command: "npx", args: ["x"] }, c: { url: "https://c.test/${env:UNSET_VAR_ZZ}" } } }));
      const lines: string[] = [];
      expect(await main(["list", "--client", "cursor", "--cwd", cwd], (s) => lines.push(s))).toBe(0);
      const text = lines.join("\n");
      expect(text).toMatch(/a\s+user\s+URL\s+yes/);
      expect(text).toContain("yes, with --run-commands");
      expect(text).toContain("UNSET_VAR_ZZ");
    } finally {
      process.env.HOME = prevHome;
    }
  });
});

describe("the new options", () => {
  it("parses --event, --guided and --server, and rejects a bad event", () => {
    expect(parseArgs(["hook", "--event", "post", "--guided", "--server", "notes"])).toMatchObject({ event: "post", guided: true, server: "notes" });
    expect(parseArgs(["scan"])).toMatchObject({ event: "pre", guided: false });
    expect(() => parseArgs(["hook", "--event", "later"])).toThrow(/must be one of/);
  });
});

describe("reading the hook's input", () => {
  it("waits for a tool that writes late, and for the end of the input", async () => {
    const { PassThrough } = await import("stream");
    const s = new PassThrough();
    const p = readStdin(s);
    setTimeout(() => s.write('{"a":'), 30);
    setTimeout(() => s.end("1}"), 60);
    expect(await p).toBe('{"a":1}');
  });
  it("gives up on a tool that never closes it, and a terminal reads as empty", async () => {
    const { PassThrough } = await import("stream");
    expect(await readStdin(new PassThrough(), 50)).toBe("");
    expect(await readStdin(Object.assign(new PassThrough(), { isTTY: true }))).toBe("");
  });
  it("the hook asks when its input cannot be read at all", async () => {
    let out = "";
    const code = await hookMain(["claude-code"], { stdin: async () => { throw new Error("EAGAIN"); }, stdout: (s: string) => ((out += s), true), stderr: () => true });
    expect(code).toBe(0);
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("ask");
  });
});

describe("isLocalUrl", () => {
  it("catches the ways to write this computer, including IPv4-mapped IPv6 and a trailing dot", async () => {
    const { isLocalUrl } = await import("./run");
    for (const u of ["http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]:8080/mcp", "http://localhost./x", "http://127.1.2.3/", "http://[::1]/", "http://10.0.0.5/", "http://app.localhost/"]) expect(isLocalUrl(u), u).toBe(true);
    for (const u of ["https://example.com/mcp", "http://8.8.8.8/"]) expect(isLocalUrl(u), u).toBe(false);
  });
});
