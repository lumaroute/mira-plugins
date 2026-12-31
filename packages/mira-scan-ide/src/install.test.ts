import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "./hook";
import { MARKER, hookCommand, install, settingsFile, uninstall, type InstallEnv } from "./install";

let root: string;
let env: InstallEnv;
const read = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
const write = (f: string, t: string) => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, t));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ide-install-"));
  env = { home: path.join(root, "home"), cwd: path.join(root, "proj"), backupDir: path.join(root, "backups"), node: "/usr/bin/node", cliJs: "/opt/plugin/dist/cli.js" };
  fs.mkdirSync(env.home, { recursive: true });
  fs.mkdirSync(env.cwd, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("hookCommand", () => {
  it("names the tool, bakes in the policy and carries the marker", () => {
    const c = hookCommand("cursor", { ...DEFAULT_POLICY, problems: "deny" }, env);
    expect(c).toBe(`"/usr/bin/node" "/opt/plugin/dist/cli.js" hook cursor --on-unscanned ask --on-check ask --on-problems deny --cursor-clean ask ${MARKER}`);
    expect(hookCommand("claude-code", DEFAULT_POLICY, env)).not.toContain("--cursor-clean");
  });
});

describe("Claude Code", () => {
  const file = () => settingsFile("claude-code", env);
  it("creates the settings file with a PreToolUse hook on MCP tools", () => {
    const r = install("claude-code", DEFAULT_POLICY, env);
    expect(r.action).toBe("added");
    const entry = read(file()).hooks.PreToolUse[0];
    expect(entry.matcher).toBe("mcp__.*");
    expect(entry.hooks[0].type).toBe("command");
    expect(entry.hooks[0].command).toBe("/usr/bin/node");
    expect(entry.hooks[0].args.join(" ")).toContain(MARKER);
  });
  it("keeps everything else in the file, including other hooks, and backs it up", () => {
    write(file(), JSON.stringify({ model: "x", permissions: { allow: ["Bash(ls)"] }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "audit.sh" }] }], Stop: [{ hooks: [{ type: "command", command: "done.sh" }] }] } }, null, 4));
    const r = install("claude-code", DEFAULT_POLICY, env);
    const after = read(file());
    expect(after.model).toBe("x");
    expect(after.permissions).toEqual({ allow: ["Bash(ls)"] });
    expect(after.hooks.Stop).toHaveLength(1);
    expect(after.hooks.PreToolUse.map((g: { matcher: string }) => g.matcher)).toEqual(["Bash", "mcp__.*"]);
    expect(fs.readFileSync(file(), "utf8")).toContain('\n    "model"'); // the file's own indent is kept
    expect(r.backup && fs.existsSync(r.backup)).toBe(true);
  });
  it("is idempotent: installing again updates our entry, never adds a second", () => {
    install("claude-code", DEFAULT_POLICY, env);
    const r = install("claude-code", { ...DEFAULT_POLICY, problems: "deny" }, env);
    expect(r.action).toBe("updated");
    const list = read(file()).hooks.PreToolUse;
    expect(list).toHaveLength(1);
    expect(list[0].hooks[0].args.join(" ")).toContain("--on-problems deny");
  });
  it("refuses a file with comments, leaves it untouched, and prints what to add by hand", () => {
    const text = '{\n  // my settings\n  "model": "x"\n}\n';
    write(file(), text);
    expect(() => install("claude-code", DEFAULT_POLICY, env)).toThrow(/comments[\s\S]*Add this by hand[\s\S]*mcp__\.\*/);
    expect(fs.readFileSync(file(), "utf8")).toBe(text);
  });
  it("refuses a file that is not JSON", () => {
    write(file(), "{ nope");
    expect(() => install("claude-code", DEFAULT_POLICY, env)).toThrow(/not valid JSON/);
    expect(fs.readFileSync(file(), "utf8")).toBe("{ nope");
  });
  it("uninstall removes only our entry and cleans up what it created", () => {
    write(file(), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "audit.sh" }] }] } }));
    install("claude-code", DEFAULT_POLICY, env);
    expect(uninstall("claude-code", env).action).toBe("removed");
    expect(read(file())).toEqual({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "audit.sh" }] }] } });
    fs.rmSync(file());
    install("claude-code", DEFAULT_POLICY, env);
    uninstall("claude-code", env);
    expect(read(file())).toEqual({});
  });
  it("uninstall with nothing installed does nothing", () => {
    expect(uninstall("claude-code", env).action).toBe("nothing-to-remove");
    write(file(), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "x" }] }] } }));
    expect(uninstall("claude-code", env).action).toBe("nothing-to-remove");
  });
});

describe("Cursor", () => {
  const file = () => settingsFile("cursor", env);
  it("adds a beforeMCPExecution hook with version 1, with failClosed even when nothing is denied", () => {
    install("cursor", DEFAULT_POLICY, env);
    const j = read(file());
    expect(j.version).toBe(1);
    expect(j.hooks.beforeMCPExecution).toHaveLength(1);
    expect(j.hooks.beforeMCPExecution[0].failClosed).toBe(true);
    expect(j.hooks.beforeMCPExecution[0].command).toContain("hook cursor");
  });
  it("sets failClosed when the policy can deny, as Cursor recommends for a security hook", () => {
    install("cursor", { ...DEFAULT_POLICY, problems: "deny" }, env);
    expect(read(file()).hooks.beforeMCPExecution[0].failClosed).toBe(true);
  });
  it("keeps the person's other hooks and removes only ours", () => {
    write(file(), JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: "./fmt.sh" }], beforeMCPExecution: [{ command: "./audit.sh" }] } }));
    install("cursor", DEFAULT_POLICY, env);
    expect(read(file()).hooks.beforeMCPExecution).toHaveLength(2);
    uninstall("cursor", env);
    expect(read(file())).toEqual({ version: 1, hooks: { afterFileEdit: [{ command: "./fmt.sh" }], beforeMCPExecution: [{ command: "./audit.sh" }] } });
  });
});

describe("Kiro", () => {
  it("writes its own hook file in the home folder, or in the project with --project", () => {
    expect(settingsFile("kiro", env)).toBe(path.join(env.home, ".kiro", "hooks", "mira-scan.json"));
    const r = install("kiro", DEFAULT_POLICY, { ...env, project: true });
    expect(r.file).toBe(path.join(env.cwd, ".kiro", "hooks", "mira-scan.json"));
    const h = read(r.file);
    expect(h).toMatchObject({ version: "v1", hooks: [{ name: "mira-scan", trigger: "PreToolUse", matcher: "@mcp", action: { type: "command" } }, { name: "mira-scan-after", trigger: "PostToolUse", matcher: "@mcp" }] });
    expect(h.hooks[0].action.command).toContain("hook kiro");
    expect(r.note).toContain("this project only");
  });
  it("tells the person the IDE may only read project hooks when installing globally", () => {
    expect(install("kiro", DEFAULT_POLICY, env).note).toContain("--project");
  });
  it("never overwrites a hook file it did not create", () => {
    const f = settingsFile("kiro", env);
    write(f, JSON.stringify({ version: "v1", hooks: [{ name: "mine" }] }));
    expect(() => install("kiro", DEFAULT_POLICY, env)).toThrow(/not created by this tool/);
    expect(read(f).hooks[0].name).toBe("mine");
    expect(uninstall("kiro", env).action).toBe("nothing-to-remove");
    expect(fs.existsSync(f)).toBe(true);
  });
  it("uninstall removes the file it made", () => {
    const r = install("kiro", DEFAULT_POLICY, env);
    expect(uninstall("kiro", env).action).toBe("removed");
    expect(fs.existsSync(r.file)).toBe(false);
  });
});

describe("the extra hooks and the plugin's own MCP server entry", () => {
  const cmds = (list: Array<{ hooks?: Array<{ command: string; args?: string[] }>; command?: string }>) => list.flatMap((g) => g.hooks?.map((h) => [h.command, ...(h.args ?? [])].join(" ")) ?? [g.command ?? ""]);
  it("Claude Code: adds after-call and session-start hooks, and an MCP entry in ~/.claude.json", () => {
    const r = install("claude-code", DEFAULT_POLICY, env);
    const s = read(settingsFile("claude-code", env));
    expect(cmds(s.hooks.PreToolUse)[0]).not.toContain("--event");
    expect(cmds(s.hooks.PostToolUse)[0]).toContain("--event post");
    expect(s.hooks.PostToolUse[0].matcher).toBe("mcp__.*");
    expect(cmds(s.hooks.SessionStart)[0]).toContain("--event start");
    expect(s.hooks.PreToolUse[0].hooks[0].timeout).toBe(90);
    const mcp = read(path.join(env.home, ".claude.json")).mcpServers["mira-scan-ide"];
    expect(mcp).toEqual({ type: "stdio", command: "/usr/bin/node", args: ["/opt/plugin/dist/cli.js", "mcp", "--managed-by", "mira-scan-ide"] });
    expect(r.mcp?.action).toBe("added");
    expect(r.mcp?.note).toContain("Quit Claude Code");
  });
  it("Cursor: adds afterMCPExecution and sessionStart, and an entry in ~/.cursor/mcp.json", () => {
    install("cursor", DEFAULT_POLICY, env);
    const s = read(settingsFile("cursor", env));
    expect(cmds(s.hooks.afterMCPExecution)[0]).toContain("--event post");
    expect(cmds(s.hooks.sessionStart)[0]).toContain("--event start");
    expect(read(path.join(env.home, ".cursor", "mcp.json")).mcpServers["mira-scan-ide"].args.slice(1)).toEqual(["mcp", "--managed-by", "mira-scan-ide"]);
  });
  it("Kiro: adds the after-call hook and the entry in the person's own settings/mcp.json, even with --project", () => {
    const r = install("kiro", DEFAULT_POLICY, { ...env, project: true });
    expect(r.mcp?.file).toBe(path.join(env.home, ".kiro", "settings", "mcp.json"));
    expect(fs.existsSync(path.join(env.cwd, ".kiro", "settings", "mcp.json"))).toBe(false);
    expect(read(r.mcp!.file).mcpServers["mira-scan-ide"].command).toBe("/usr/bin/node");
  });
  it("keeps the person's other servers and settings, and backs the file up", () => {
    write(path.join(env.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { github: { url: "https://x" } }, other: 1 }, null, 2));
    const r = install("cursor", DEFAULT_POLICY, env);
    const after = read(path.join(env.home, ".cursor", "mcp.json"));
    expect(Object.keys(after.mcpServers)).toEqual(["github", "mira-scan-ide"]);
    expect(after.other).toBe(1);
    expect(r.mcp?.backup && fs.existsSync(r.mcp.backup)).toBe(true);
  });
  it("never replaces an entry named mira-scan-ide that it did not write", () => {
    write(path.join(env.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { "mira-scan-ide": { command: "something-else" } } }));
    const r = install("cursor", DEFAULT_POLICY, env);
    expect(r.mcp?.action).toBe("kept");
    expect(read(path.join(env.home, ".cursor", "mcp.json")).mcpServers["mira-scan-ide"]).toEqual({ command: "something-else" });
    uninstall("cursor", env);
    expect(read(path.join(env.home, ".cursor", "mcp.json")).mcpServers["mira-scan-ide"]).toEqual({ command: "something-else" });
  });
  it("is idempotent: a second install changes nothing but the timestamp-free content", () => {
    install("claude-code", DEFAULT_POLICY, env);
    const a = fs.readFileSync(settingsFile("claude-code", env), "utf8");
    const m = fs.readFileSync(path.join(env.home, ".claude.json"), "utf8");
    const r = install("claude-code", DEFAULT_POLICY, env);
    expect(fs.readFileSync(settingsFile("claude-code", env), "utf8")).toBe(a);
    expect(fs.readFileSync(path.join(env.home, ".claude.json"), "utf8")).toBe(m);
    expect(r.action).toBe("updated");
    expect(r.mcp?.action).toBe("updated");
  });
  it("uninstall removes all three hooks and the entry, and nothing else", () => {
    write(settingsFile("claude-code", env), JSON.stringify({ model: "x", hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "fmt.sh" }] }] } }));
    write(path.join(env.home, ".claude.json"), JSON.stringify({ mcpServers: { github: { url: "https://x" } } }));
    install("claude-code", DEFAULT_POLICY, env);
    const r = uninstall("claude-code", env);
    expect(r.action).toBe("removed");
    expect(r.mcp?.action).toBe("removed");
    expect(read(settingsFile("claude-code", env))).toEqual({ model: "x", hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "fmt.sh" }] }] } });
    expect(read(path.join(env.home, ".claude.json"))).toEqual({ mcpServers: { github: { url: "https://x" } } });
  });
  it("uninstall with nothing installed says so and creates no file", () => {
    const r = uninstall("cursor", env);
    expect(r.action).toBe("nothing-to-remove");
    expect(r.mcp?.action).toBe("nothing-to-remove");
    expect(fs.existsSync(path.join(env.home, ".cursor", "mcp.json"))).toBe(false);
  });
  it("leaves a config with comments alone, and prints what to add", () => {
    write(path.join(env.home, ".cursor", "mcp.json"), '{\n // mine\n "mcpServers": {}\n}\n');
    expect(() => install("cursor", DEFAULT_POLICY, env)).toThrow(/comments/);
  });
  it("--guided is baked into the asking hook only", () => {
    expect(hookCommand("claude-code", { ...DEFAULT_POLICY, guided: true }, env)).toContain("--guided");
    expect(hookCommand("claude-code", { ...DEFAULT_POLICY, guided: true }, env, "post")).not.toContain("--guided");
    expect(hookCommand("claude-code", DEFAULT_POLICY, env)).not.toContain("--guided");
  });
});

describe("what the reviews found in install", () => {
  it("Claude Code: the asking hook blocks the call if the hook itself fails", () => {
    install("claude-code", DEFAULT_POLICY, env);
    const s = read(settingsFile("claude-code", env));
    expect(s.hooks.PreToolUse[0].hooks[0].onFailure).toBe("block");
    expect(s.hooks.PostToolUse[0].hooks[0].onFailure).toBeUndefined();
  });
  it("quotes a path with $, a backtick or a backslash for the shell", () => {
    const c = hookCommand("claude-code", DEFAULT_POLICY, { node: "/usr/bin/node", cliJs: "/opt/a $b/`c`/d\\e/cli.js" });
    if (process.platform !== "win32") expect(c).toContain('"/opt/a \\$b/\\`c\\`/d\\\\e/cli.js"');
  });
  it("uninstall takes out only its own hook from a group the person also uses", () => {
    write(settingsFile("claude-code", env), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "mcp__.*", hooks: [{ type: "command", command: "mine.sh" }] }] } }));
    install("claude-code", DEFAULT_POLICY, env);
    const f = settingsFile("claude-code", env);
    const s = read(f);
    s.hooks.PreToolUse[1].hooks.push({ type: "command", command: "theirs.sh" }); // the person added a hook to our group
    fs.writeFileSync(f, JSON.stringify(s));
    uninstall("claude-code", env);
    const after = read(f);
    expect(after.hooks.PreToolUse).toEqual([{ matcher: "mcp__.*", hooks: [{ type: "command", command: "mine.sh" }] }, { matcher: "mcp__.*", hooks: [{ type: "command", command: "theirs.sh" }] }]);
  });
  it("installing again keeps the person's own hook that sits in our matcher group", () => {
    install("claude-code", DEFAULT_POLICY, env);
    const f = settingsFile("claude-code", env);
    const s = read(f);
    s.hooks.PreToolUse[0].hooks.push({ type: "command", command: "theirs.sh" });
    fs.writeFileSync(f, JSON.stringify(s));
    install("claude-code", { ...DEFAULT_POLICY, problems: "deny" }, env);
    const all = read(f).hooks.PreToolUse.flatMap((g: { hooks: Array<{ command: string; args?: string[] }> }) => g.hooks);
    expect(all.filter((h: { command: string }) => h.command === "theirs.sh")).toHaveLength(1);
    expect(all.filter((h: { args?: string[] }) => h.args?.includes("--managed-by"))).toHaveLength(1);
  });
  it("Claude Code: the hook is in exec form, so a path with spaces needs no quoting and no shell", () => {
    install("claude-code", DEFAULT_POLICY, { ...env, node: "C:\\Program Files\\nodejs\\node.exe", cliJs: "C:\\My Tools\\mira scan\\cli.js" });
    const h = read(settingsFile("claude-code", env)).hooks.PreToolUse[0].hooks[0];
    expect(h.command).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(h.args.slice(0, 3)).toEqual(["C:\\My Tools\\mira scan\\cli.js", "hook", "claude-code"]);
    expect(JSON.stringify(h)).not.toContain('\\"');
  });
  it("Kiro --project: uninstall removes an entry an older version wrote into the project, and keeps the shared one", () => {
    write(path.join(env.cwd, ".kiro", "settings", "mcp.json"), JSON.stringify({ mcpServers: { "mira-scan-ide": { command: "/usr/bin/node", args: ["/opt/plugin/dist/cli.js", "mcp", "--managed-by", "mira-scan-ide"] } } }));
    install("kiro", DEFAULT_POLICY, { ...env, project: true });
    const r = uninstall("kiro", { ...env, project: true });
    expect(read(path.join(env.cwd, ".kiro", "settings", "mcp.json")).mcpServers).toEqual({});
    expect(read(path.join(env.home, ".kiro", "settings", "mcp.json")).mcpServers["mira-scan-ide"]).toBeDefined();
    expect(r.mcp?.note).toContain("shared by every project");
  });
  it("leaves a config alone when it holds a whole number too big to rewrite exactly", () => {
    const f = path.join(env.home, ".claude.json");
    write(f, '{ "numStartups": 12345678901234567890, "mcpServers": {} }');
    expect(() => install("claude-code", DEFAULT_POLICY, env)).toThrow(/too large to rewrite/);
    expect(fs.readFileSync(f, "utf8")).toContain("12345678901234567890");
  });
});
