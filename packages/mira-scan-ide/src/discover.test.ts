import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudePluginServers, discoverClients, fingerprintOf, readRawEntry } from "./discover";
import type { ClientId, DiscoverContext } from "./types";

let home: string;
let cwd: string;
const ctx = (): DiscoverContext => ({ home, cwd, platform: "linux", env: {} });
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const find = (client: ClientId, name: string) => discoverClients(ctx(), [client]).servers.find((s) => s.name === name);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ide-home-"));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ide-cwd-"));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

describe("discoverClients", () => {
  it("finds nothing, quietly, when no tool is installed", () => {
    expect(discoverClients(ctx())).toEqual({ servers: [], filesRead: [], problems: [] });
  });

  it("Claude Code: user, project and per-project (local) servers", () => {
    write(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { u: { type: "http", url: "https://u.test/mcp" } }, projects: { [cwd]: { mcpServers: { l: { command: "npx", args: ["-y", "pkg"] } } } } }));
    write(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { p: { type: "stdio", command: "node", args: ["s.js"] } } }));
    const got = Object.fromEntries(discoverClients(ctx(), ["claude-code"]).servers.map((s) => [s.name, s.scope]));
    expect(got).toEqual({ u: "user", l: "local", p: "project" });
    expect(find("claude-code", "l")?.entryPath).toEqual(["projects", cwd, "mcpServers", "l"]);
  });

  it("Claude Code: a url with no type is marked invalid, because Claude Code skips it", () => {
    write(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { a: { url: "https://a.test" }, b: { type: "streamable-http", url: "https://b.test" }, c: { type: "sse", url: "https://c.test" } } }));
    expect(find("claude-code", "a")?.spec.transportHint).toBe("invalid");
    expect(find("claude-code", "b")?.spec.transportHint).toBe("http");
    expect(find("claude-code", "c")?.spec.transportHint).toBe("sse");
  });

  it("Cursor: user and project files, env and header NAMES only", () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { s: { command: "python", args: ["x.py"], env: { API_KEY: "sk-secret-value" } }, r: { url: "https://r.test", headers: { Authorization: "Bearer zzz" } } } }));
    const s = find("cursor", "s");
    expect(s?.spec.envKeys).toEqual(["API_KEY"]);
    expect(JSON.stringify(discoverClients(ctx(), ["cursor"]))).not.toMatch(/sk-secret-value|Bearer zzz/);
    expect(find("cursor", "r")?.spec.headerKeys).toEqual(["Authorization"]);
  });

  it("Kiro: reads disabled and auto-approve", () => {
    write(path.join(home, ".kiro", "settings", "mcp.json"), JSON.stringify({ mcpServers: { a: { command: "uvx", args: ["x"], autoApprove: ["t1"], disabled: true }, b: { url: "https://b.test/mcp" } } }));
    expect(find("kiro", "a")?.spec).toMatchObject({ autoApprove: true, disabled: true });
    expect(find("kiro", "b")?.spec.autoApprove).toBe(false);
  });

  it("Gemini CLI: httpUrl is Streamable HTTP, url is SSE, trust skips approval", () => {
    write(path.join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { h: { httpUrl: "https://h.test/mcp", trust: true }, s: { url: "https://s.test/sse" } } }));
    expect(find("gemini-cli", "h")?.spec).toMatchObject({ transportHint: "http", autoApprove: true, url: "https://h.test/mcp" });
    expect(find("gemini-cli", "s")?.spec.transportHint).toBe("sse");
  });

  it("OpenCode: v2 (mcp.servers) and older (mcp.<name>), with comments in the file", () => {
    write(path.join(home, ".config", "opencode", "opencode.jsonc"), `{ // my config\n "mcp": { "servers": { "a": { "type": "local", "command": ["npx","-y","pkg"], "environment": {"K":"v"}, }, "b": { "type":"remote","url":"https://b.test/mcp","disabled":true } } } }`);
    write(path.join(cwd, "opencode.json"), JSON.stringify({ mcp: { old: { type: "local", command: ["node", "x.js"], enabled: false } } }));
    const a = find("opencode", "a");
    expect(a?.spec).toMatchObject({ command: "npx", args: ["-y", "pkg"], envKeys: ["K"] });
    expect(a?.entryPath).toEqual(["mcp", "servers", "a"]);
    expect(find("opencode", "b")?.spec.disabled).toBe(true);
    expect(find("opencode", "old")?.spec).toMatchObject({ command: "node", disabled: true });
  });

  it("Codex: reads config.toml tables, env_vars and approval mode", () => {
    write(path.join(home, ".codex", "config.toml"), `model = "x"\n[mcp_servers.fs]\ncommand = "npx"\nargs = ["-y", "@a/fs"]\nenv_vars = ["TOKEN_A"]\ndefault_tools_approval_mode = "approve"\n[mcp_servers.fs.env]\nB = "1"\n[mcp_servers."my web"]\nurl = "https://w.test/mcp"\nenabled = false\n`);
    expect(find("codex", "fs")?.spec).toMatchObject({ command: "npx", args: ["-y", "@a/fs"], autoApprove: true });
    expect(find("codex", "fs")?.spec.envKeys.sort()).toEqual(["B", "TOKEN_A"]);
    expect(find("codex", "my web")?.spec).toMatchObject({ transport: "remote", disabled: true });
  });

  it("VS Code: servers key in .vscode/mcp.json, with comments", () => {
    write(path.join(cwd, ".vscode", "mcp.json"), `{\n // note\n "servers": { "pw": { "type": "stdio", "command": "npx", "args": ["-y","@playwright/mcp@latest"] }, "h": { "type": "http", "url": "https://h.test/mcp" } } }`);
    expect(find("vscode", "pw")?.spec.command).toBe("npx");
    expect(find("vscode", "h")?.spec.transportHint).toBe("http");
  });

  it("Devin, Claude Desktop and Copilot CLI locations", () => {
    write(path.join(home, ".config", "devin", "mcp_config.json"), JSON.stringify({ mcpServers: { d: { url: "https://d.test/mcp", transport: "http" } } }));
    write(path.join(cwd, ".devin", "mcp_config.local.json"), JSON.stringify({ mcpServers: { dl: { command: "node", args: ["a.js"] } } }));
    write(path.join(home, ".config", "Claude", "claude_desktop_config.json"), JSON.stringify({ mcpServers: { cd: { command: "npx", args: ["x"] } } }));
    write(path.join(home, ".copilot", "mcp-config.json"), JSON.stringify({ mcpServers: { cp: { command: "node", args: ["b.js"] } } }));
    expect(find("devin", "d")?.spec.transportHint).toBe("http");
    expect(find("devin", "dl")?.scope).toBe("local");
    expect(find("claude-desktop", "cd")?.spec.command).toBe("npx");
    expect(find("copilot-cli", "cp")?.scope).toBe("user");
  });

  it("reports a file it cannot parse and carries on", () => {
    write(path.join(home, ".cursor", "mcp.json"), "{ not json");
    write(path.join(home, ".kiro", "settings", "mcp.json"), JSON.stringify({ mcpServers: { ok: { command: "x" } } }));
    const r = discoverClients(ctx());
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain("Cursor");
    expect(r.servers.map((s) => s.name)).toEqual(["ok"]);
  });

  it("limits discovery to the clients asked for", () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { a: { command: "x" } } }));
    write(path.join(home, ".kiro", "settings", "mcp.json"), JSON.stringify({ mcpServers: { b: { command: "y" } } }));
    expect(discoverClients(ctx(), ["kiro"]).servers.map((s) => s.name)).toEqual(["b"]);
  });

  it("readRawEntry gives the entry as written, found again by its path", () => {
    write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { a: { command: "x", env: { K: "value" } } } }));
    const s = find("cursor", "a")!;
    expect(readRawEntry(s)).toEqual({ command: "x", env: { K: "value" } });
  });
});

describe("fingerprintOf", () => {
  const base = { transport: "stdio" as const, command: "npx", args: ["-y", "a"], envKeys: ["K"], headerKeys: [], autoApprove: false, disabled: false };
  it("changes when what runs changes, not when a secret value changes", () => {
    expect(fingerprintOf(base)).toBe(fingerprintOf({ ...base }));
    expect(fingerprintOf(base)).not.toBe(fingerprintOf({ ...base, args: ["-y", "b"] }));
    expect(fingerprintOf(base)).not.toBe(fingerprintOf({ ...base, command: "node" }));
  });
  it("ignores the order of env names and the on/off switch", () => {
    expect(fingerprintOf({ ...base, envKeys: ["A", "B"] })).toBe(fingerprintOf({ ...base, envKeys: ["B", "A"], disabled: true }));
  });
});

describe("Claude Code plugin servers", () => {
  const install = (id: string, folder: string): string => {
    const root = path.join(home, ".claude", "plugins", "cache", folder);
    write(path.join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { [id]: [{ scope: "user", installPath: root, version: "1.0.0" }] } }));
    return root;
  };
  it("names them the way Claude Code does, plugin_<plugin>_<server>, and keeps ${CLAUDE_PLUGIN_ROOT} out of the fingerprint", () => {
    const root = install("fetchy@market", "fetchy");
    write(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { web: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } } }));
    const s = discoverClients(ctx(), ["claude-code"]).servers.find((x) => x.name === "plugin_fetchy_web")!;
    expect(s).toMatchObject({ client: "claude-code", scope: "user", pluginRoot: root, entryPath: ["mcpServers", "web"] });
    expect(s.spec.args).toEqual(["${CLAUDE_PLUGIN_ROOT}/server.js"]);
    const again = install("fetchy@market", "fetchy-2");
    write(path.join(again, ".mcp.json"), JSON.stringify({ mcpServers: { web: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } } }));
    expect(claudePluginServers(ctx())[0].fingerprint).toBe(s.fingerprint);
  });
  it("reads a flat .mcp.json and the inline map in plugin.json, and ignores a plugin that is gone", () => {
    const root = install("a@m", "a");
    write(path.join(root, ".mcp.json"), JSON.stringify({ one: { command: "uvx", args: ["x"] } }));
    write(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "a", mcpServers: { two: { url: "https://x.example/mcp", type: "http" } } }));
    expect(claudePluginServers(ctx()).map((s) => s.name).sort()).toEqual(["plugin_a_one", "plugin_a_two"]);
    fs.rmSync(root, { recursive: true });
    expect(claudePluginServers(ctx())).toEqual([]);
  });
});
