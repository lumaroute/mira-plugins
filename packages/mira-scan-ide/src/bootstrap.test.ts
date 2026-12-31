import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ensureScan, fitsRange, localScanEntry, SCAN_RANGE } from "./bootstrap";
import { cliCommand } from "./run";

let root = "";
let data = "";
const started: { dir: string; spec: string }[] = [];
const deps = (env: NodeJS.ProcessEnv, now = Date.now()) => ({ env, now: () => now, startInstall: (dir: string, spec: string) => { started.push({ dir, spec }); } });
const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ PATH: path.join(root, "empty"), CLAUDE_PLUGIN_DATA: data, ...extra });

function fakeLocalScan(version: string) {
  const pkg = path.join(data, "cli", "node_modules", "@mira-tools", "scan");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@mira-tools/scan", version, bin: { "mira-scan": "dist/cli.js" } }));
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "");
  return path.join(pkg, "dist", "cli.js");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "boot-"));
  data = path.join(root, "data");
  fs.mkdirSync(path.join(root, "empty"));
  started.length = 0;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("fitsRange", () => {
  it("accepts the same minor with the same or a newer patch, and nothing else", () => {
    expect(SCAN_RANGE).toBe("~0.1.1");
    expect(fitsRange("0.1.1")).toBe(true);
    expect(fitsRange("0.1.0")).toBe(false);
    expect(fitsRange("0.1.9")).toBe(true);
    expect(fitsRange("0.2.0")).toBe(false);
    expect(fitsRange("1.1.0")).toBe(false);
    expect(fitsRange("nonsense")).toBe(false);
  });
});

describe("ensureScan", () => {
  it("does nothing when MIRA_SCAN_BIN is set or mira-scan is on the PATH", () => {
    expect(ensureScan(deps(env({ MIRA_SCAN_BIN: "/x/mira-scan" }))).action).toBe("present");
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "mira-scan"), "#!/bin/sh\n", { mode: 0o755 });
    expect(ensureScan(deps(env({ PATH: bin }))).action).toBe("on-path");
    expect(started).toEqual([]);
  });

  it("installs into the plugin's own data folder, in the background, and says so", () => {
    const r = ensureScan(deps(env()));
    expect(r.action).toBe("installing");
    expect(r.message).toMatch(/Installing it for this plugin in the background/);
    expect(started).toEqual([{ dir: path.join(data, "cli"), spec: "@mira-tools/scan@~0.1.1" }]);
  });

  it("does not start a second install while one is running, and retries after a stale lock", () => {
    ensureScan(deps(env(), 1_000_000));
    expect(ensureScan(deps(env(), 1_000_000 + 60_000)).action).toBe("already-installing");
    fs.utimesSync(path.join(data, "cli", ".installing"), new Date(0), new Date(0));
    expect(ensureScan(deps(env())).action).toBe("installing");
    expect(started).toHaveLength(2);
  });

  it("leaves a copy that fits the range alone, and replaces one that does not", () => {
    fakeLocalScan("0.1.3");
    expect(ensureScan(deps(env())).action).toBe("present");
    fakeLocalScan("0.0.9");
    expect(ensureScan(deps(env())).action).toBe("installing");
  });

  it("says how to install by hand when it has no data folder to use", () => {
    const r = ensureScan(deps({ PATH: path.join(root, "empty") }));
    expect(r.action).toBe("cannot");
    expect(r.message).toMatch(/npm install -g @mira-tools\/scan/);
  });
});

describe("which Mira Scan the plugin runs", () => {
  it("prefers MIRA_SCAN_BIN, then the PATH, then its own copy", () => {
    const entry = fakeLocalScan("0.1.1");
    expect(localScanEntry(env())).toBe(entry);
    expect(cliCommand(env({ MIRA_SCAN_BIN: "/x/mine" }))).toEqual({ command: "/x/mine", prefix: [] });
    expect(cliCommand(env())).toEqual({ command: process.execPath, prefix: [entry] });
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "mira-scan"), "#!/bin/sh\n", { mode: 0o755 });
    expect(cliCommand(env({ PATH: bin }))).toEqual({ command: "mira-scan", prefix: [] });
  });

  it("falls back to the plain name, which then fails with the usual 'is Mira Scan installed' message", () => {
    expect(cliCommand(env())).toEqual({ command: "mira-scan", prefix: [] });
  });
});

import { isOwnServer, pluginOwnServers, PLUGIN_SERVER_NAME } from "./guard";
import { matchServers } from "./hook";

describe("the plugin's own MCP server, when the hook runs from the marketplace plugin", () => {
  const cli = () => path.join(root, "plugin", "lib", "cli.js");
  const mk = () => { fs.mkdirSync(path.join(root, "plugin", "lib"), { recursive: true }); fs.writeFileSync(cli(), ""); };
  it("is recognised as ours, and only when this file is inside CLAUDE_PLUGIN_ROOT", () => {
    mk();
    const [s] = pluginOwnServers({ CLAUDE_PLUGIN_ROOT: path.join(root, "plugin") }, cli());
    expect(isOwnServer(s, cli())).toBe(true);
    expect(pluginOwnServers({}, cli())).toEqual([]);
    expect(pluginOwnServers({ CLAUDE_PLUGIN_ROOT: path.join(root, "elsewhere") }, cli())).toEqual([]);
    expect(pluginOwnServers({ CLAUDE_PLUGIN_ROOT: path.join(root, "plugin") }, path.join(root, "plugin", "..", "x.js"))).toEqual([]);
  });

  it("matches the tool names Claude Code gives a plugin's server, and not another plugin's", () => {
    mk();
    const servers = pluginOwnServers({ CLAUDE_PLUGIN_ROOT: path.join(root, "plugin") }, cli());
    const hit = matchServers("claude-code", { tool_name: `mcp__${PLUGIN_SERVER_NAME}__guard_status` }, servers);
    expect(hit?.matches).toHaveLength(1);
    expect(matchServers("claude-code", { tool_name: "mcp__plugin_other_guard__guard_status" }, servers)?.matches).toHaveLength(0);
  });
});
