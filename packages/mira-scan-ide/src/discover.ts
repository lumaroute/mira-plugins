// Finds the MCP servers that AI coding tools have installed, by reading each tool's own config files.
// Read-only. Secrets stay in the files: only the NAMES of env vars and headers are kept.
//
// File locations and shapes come from each tool's documentation. Where a path could
// not be confirmed from documentation it is marked "unverified" below, and a missing file is simply skipped.
import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { parse as parseToml } from "smol-toml";
import { parseJsonc } from "./jsonc";
import type { ClientId, ClientServer, DiscoverContext, Discovery, Scope, ServerSpec } from "./types";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

export const CLIENT_LABELS: Record<ClientId, string> = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  cursor: "Cursor",
  kiro: "Kiro",
  opencode: "OpenCode",
  codex: "Codex",
  "gemini-cli": "Gemini CLI",
  vscode: "VS Code",
  devin: "Devin / Windsurf",
  "copilot-cli": "Copilot CLI",
};
export const ALL_CLIENTS = Object.keys(CLIENT_LABELS) as ClientId[];

/** How an entry in a client's servers map is shaped. */
type Shape = "mcpServers" | "opencode" | "codex";

interface Source {
  file: string;
  scope: Scope;
  format: "json" | "toml";
  /** Where the servers map sits inside the file. */
  at: string[];
  shape: Shape;
}

interface ClientDef {
  id: ClientId;
  sources(ctx: DiscoverContext): Source[];
}

const j = (...p: string[]) => path.join(...p);
const xdgConfig = (ctx: DiscoverContext) => ctx.env.XDG_CONFIG_HOME || j(ctx.home, ".config");
const appData = (ctx: DiscoverContext) => ctx.env.APPDATA || j(ctx.home, "AppData", "Roaming");

const DEFS: ClientDef[] = [
  {
    id: "claude-code",
    sources: (c) => [
      { file: j(c.home, ".claude.json"), scope: "user", format: "json", at: ["mcpServers"], shape: "mcpServers" },
      { file: j(c.cwd, ".mcp.json"), scope: "project", format: "json", at: ["mcpServers"], shape: "mcpServers" },
    ],
  },
  {
    id: "claude-desktop",
    sources: (c) => [
      {
        file:
          c.platform === "win32"
            ? j(appData(c), "Claude", "claude_desktop_config.json")
            : c.platform === "darwin"
              ? j(c.home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
              : j(xdgConfig(c), "Claude", "claude_desktop_config.json"),
        scope: "user",
        format: "json",
        at: ["mcpServers"],
        shape: "mcpServers",
      },
    ],
  },
  {
    id: "cursor",
    sources: (c) => [
      { file: j(c.home, ".cursor", "mcp.json"), scope: "user", format: "json", at: ["mcpServers"], shape: "mcpServers" },
      { file: j(c.cwd, ".cursor", "mcp.json"), scope: "project", format: "json", at: ["mcpServers"], shape: "mcpServers" },
    ],
  },
  {
    id: "kiro",
    sources: (c) => [
      { file: j(c.home, ".kiro", "settings", "mcp.json"), scope: "user", format: "json", at: ["mcpServers"], shape: "mcpServers" },
      { file: j(c.cwd, ".kiro", "settings", "mcp.json"), scope: "project", format: "json", at: ["mcpServers"], shape: "mcpServers" },
    ],
  },
  {
    id: "gemini-cli",
    sources: (c) => [
      { file: j(c.home, ".gemini", "settings.json"), scope: "user", format: "json", at: ["mcpServers"], shape: "mcpServers" },
      { file: j(c.cwd, ".gemini", "settings.json"), scope: "project", format: "json", at: ["mcpServers"], shape: "mcpServers" },
    ],
  },
  {
    id: "devin",
    sources: (c) => [
      { file: j(xdgConfig(c), "devin", "mcp_config.json"), scope: "user", format: "json", at: ["mcpServers"], shape: "mcpServers" },
      { file: j(c.cwd, ".devin", "mcp_config.json"), scope: "project", format: "json", at: ["mcpServers"], shape: "mcpServers" },
      { file: j(c.cwd, ".devin", "mcp_config.local.json"), scope: "local", format: "json", at: ["mcpServers"], shape: "mcpServers" },
      // unverified: the older Windsurf location, kept so existing installs are still found
      { file: j(c.home, ".codeium", "windsurf", "mcp_config.json"), scope: "user", format: "json", at: ["mcpServers"], shape: "mcpServers" },
    ],
  },
  {
    id: "copilot-cli",
    sources: (c) => [
      { file: j(c.env.COPILOT_HOME || j(c.home, ".copilot"), "mcp-config.json"), scope: "user", format: "json", at: ["mcpServers"], shape: "mcpServers" },
    ],
  },
  {
    id: "vscode",
    sources: (c) => [
      { file: j(c.cwd, ".vscode", "mcp.json"), scope: "project", format: "json", at: ["servers"], shape: "mcpServers" },
      // unverified: the user-profile file is documented as "user-profile mcp.json" without a path
      {
        file:
          c.platform === "win32"
            ? j(appData(c), "Code", "User", "mcp.json")
            : c.platform === "darwin"
              ? j(c.home, "Library", "Application Support", "Code", "User", "mcp.json")
              : j(xdgConfig(c), "Code", "User", "mcp.json"),
        scope: "user",
        format: "json",
        at: ["servers"],
        shape: "mcpServers",
      },
    ],
  },
  {
    id: "opencode",
    sources: (c) =>
      [
        j(xdgConfig(c), "opencode", "opencode.json"),
        j(xdgConfig(c), "opencode", "opencode.jsonc"),
        j(c.cwd, "opencode.json"),
        j(c.cwd, "opencode.jsonc"),
      ].map((file, i): Source => ({ file, scope: i < 2 ? "user" : "project", format: "json", at: ["mcp"], shape: "opencode" })),
  },
  {
    id: "codex",
    sources: (c) => [
      { file: j(c.env.CODEX_HOME || j(c.home, ".codex"), "config.toml"), scope: "user", format: "toml", at: ["mcp_servers"], shape: "codex" },
      { file: j(c.cwd, ".codex", "config.toml"), scope: "project", format: "toml", at: ["mcp_servers"], shape: "codex" },
    ],
  },
];

export function sourcesFor(client: ClientId, ctx: DiscoverContext): Source[] {
  return DEFS.find((d) => d.id === client)?.sources(ctx) ?? [];
}

function at(root: unknown, keys: string[]): unknown {
  let cur = root;
  for (const k of keys) {
    if (!isObj(cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

function finish(partial: Omit<ServerSpec, "args"> & { args?: string[] }): { spec: ServerSpec } {
  return { spec: { ...partial, args: partial.args ?? [] } };
}

/** Each tool names the transport differently. Returns undefined when the entry does not say. */
function transportHintOf(raw: Obj, client: ClientId): ServerSpec["transportHint"] {
  const type = (str(raw.type) ?? str(raw.transport) ?? "").toLowerCase();
  if (client === "gemini-cli") return str(raw.httpUrl) ? "http" : str(raw.url) ? "sse" : undefined; // httpUrl = Streamable HTTP, url = SSE
  if (type === "sse") return "sse";
  if (type === "ws" || type === "websocket") return "ws";
  if (type === "http" || type === "streamable-http" || type === "streamablehttp" || type === "remote") return "http";
  // Claude Code reads an entry with a url and no type as a stdio server and skips it.
  if (client === "claude-code") return "invalid";
  return undefined;
}

function fromMcpServers(raw: Obj, client: ClientId): { spec: ServerSpec } | undefined {
  const url = str(raw.url) ?? str(raw.httpUrl) ?? str(raw.serverUrl);
  const headerKeys = isObj(raw.headers) ? Object.keys(raw.headers) : [];
  const envKeys = isObj(raw.env) ? Object.keys(raw.env) : [];
  // Each tool names "skip my approval prompt" differently.
  const autoApprove =
    client === "kiro" ? strings(raw.autoApprove).length > 0 : client === "gemini-cli" ? raw.trust === true : false;
  const disabled = raw.disabled === true;
  if (url) return finish({ transport: "remote", url, envKeys, headerKeys, autoApprove, disabled, transportHint: transportHintOf(raw, client) });
  const command = str(raw.command);
  if (!command) return undefined;
  return finish({ transport: "stdio", command, args: strings(raw.args), cwd: str(raw.cwd), envKeys, headerKeys, autoApprove, disabled });
}

function fromOpencode(raw: Obj): { spec: ServerSpec } | undefined {
  const disabled = raw.disabled === true || raw.enabled === false;
  const headerKeys = isObj(raw.headers) ? Object.keys(raw.headers) : [];
  if (raw.type === "remote") {
    const url = str(raw.url);
    return url ? finish({ transport: "remote", url, envKeys: [], headerKeys, autoApprove: false, disabled, transportHint: "http" }) : undefined;
  }
  if (raw.type === "local") {
    const cmd = strings(raw.command);
    if (cmd.length === 0) return undefined;
    const env = isObj(raw.environment) ? raw.environment : isObj(raw.env) ? raw.env : {};
    return finish({ transport: "stdio", command: cmd[0], args: cmd.slice(1), cwd: str(raw.cwd), envKeys: Object.keys(env), headerKeys, autoApprove: false, disabled });
  }
  return undefined;
}

function fromCodex(raw: Obj): { spec: ServerSpec } | undefined {
  const disabled = raw.enabled === false;
  const mode = str(raw.default_tools_approval_mode);
  const autoApprove = mode === "approve" || mode === "auto";
  const headerKeys = [...(isObj(raw.http_headers) ? Object.keys(raw.http_headers) : []), ...(isObj(raw.env_http_headers) ? Object.keys(raw.env_http_headers) : [])];
  const url = str(raw.url);
  if (url) return finish({ transport: "remote", url, envKeys: [], headerKeys, autoApprove, disabled, transportHint: "http" });
  const command = str(raw.command);
  if (!command) return undefined;
  const envKeys = [...(isObj(raw.env) ? Object.keys(raw.env) : []), ...strings(raw.env_vars)];
  return finish({ transport: "stdio", command, args: strings(raw.args), cwd: str(raw.cwd), envKeys, headerKeys, autoApprove, disabled });
}

/** What runs, as written in the config. Env VALUES are never part of it; env NAMES are. */
export function fingerprintOf(spec: ServerSpec): string {
  const canonical = JSON.stringify({
    t: spec.transport,
    c: spec.command ?? null,
    a: spec.args,
    d: spec.cwd ?? null,
    u: spec.url ?? null,
    e: [...spec.envKeys].sort(),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

interface Entry {
  name: string;
  parsed: { spec: ServerSpec };
  /** Path to the map holding this entry (without the entry's own name). */
  mapPath: string[];
}

function entriesOf(map: unknown, mapPath: string[], shape: Shape, client: ClientId): Entry[] {
  if (!isObj(map)) return [];
  let table: Obj = map;
  let tablePath = mapPath;
  if (shape === "opencode" && isObj(map.servers)) {
    // OpenCode v2 nests servers under `mcp.servers`. Older configs put them directly under `mcp`.
    table = map.servers;
    tablePath = [...mapPath, "servers"];
  }
  const out: Entry[] = [];
  for (const [name, raw] of Object.entries(table)) {
    if (!isObj(raw)) continue;
    const parsed = shape === "opencode" ? fromOpencode(raw) : shape === "codex" ? fromCodex(raw) : fromMcpServers(raw, client);
    if (parsed) out.push({ name, parsed, mapPath: tablePath });
  }
  return out;
}

/**
 * The MCP servers of the Claude Code plugins the person installed. Claude Code names them plugin_<plugin>_<server>
 * (tools: mcp__plugin_<plugin>_<server>__<tool>), and the entry is in the plugin's own .mcp.json or plugin.json, not in
 * any config file the person edits. They are the person's own: they chose to install the plugin.
 */
export function claudePluginServers(ctx: DiscoverContext): ClientServer[] {
  const out: ClientServer[] = [];
  let installed: unknown;
  try {
    installed = parseJsonc(fs.readFileSync(j(ctx.home, ".claude", "plugins", "installed_plugins.json"), "utf8")).value;
  } catch {
    return out;
  }
  const plugins = isObj(installed) && isObj(installed.plugins) ? installed.plugins : {};
  const seen = new Set<string>();
  for (const [id, list] of Object.entries(plugins)) {
    const plugin = id.split("@")[0];
    for (const inst of Array.isArray(list) ? list : [list]) {
      const root = isObj(inst) ? str(inst.installPath) : undefined;
      if (!root || !fs.existsSync(root)) continue;
      // The root .mcp.json first, then plugin.json; a later name replaces an earlier one (as Claude Code does).
      const found = new Map<string, { file: string; entryPath: string[] }>();
      const add = (file: string, wrapper: string[]): void => {
        let data: unknown;
        try {
          data = parseJsonc(fs.readFileSync(file, "utf8")).value;
        } catch {
          return;
        }
        const map = wrapper.length ? at(data, wrapper) : data;
        const table = isObj(map) && isObj(map.mcpServers) ? map.mcpServers : map;
        const base = isObj(map) && isObj(map.mcpServers) ? [...wrapper, "mcpServers"] : wrapper;
        if (isObj(table)) for (const key of Object.keys(table)) found.set(key, { file, entryPath: [...base, key] });
      };
      add(j(root, ".mcp.json"), []);
      add(j(root, ".claude-plugin", "plugin.json"), ["mcpServers"]);
      for (const [key, where] of found) {
        const raw = readRawEntry({ ...where, format: "json" });
        const parsed = raw && fromMcpServers(raw, "claude-code");
        const name = `plugin_${plugin}_${key}`;
        if (!parsed || seen.has(`${root}\0${name}`)) continue;
        seen.add(`${root}\0${name}`);
        out.push({ client: "claude-code", scope: "user", file: where.file, name, spec: parsed.spec, fingerprint: fingerprintOf(parsed.spec), entryPath: where.entryPath, format: "json", pluginRoot: root });
      }
    }
  }
  return out;
}

export function discoverClients(ctx: DiscoverContext, only?: ClientId[]): Discovery {
  const result: Discovery = { servers: [], filesRead: [], problems: [] };
  for (const def of DEFS) {
    if (only && !only.includes(def.id)) continue;
    if (def.id === "claude-code") result.servers.push(...claudePluginServers(ctx));
    for (const src of def.sources(ctx)) {
      let text: string;
      try {
        text = fs.readFileSync(src.file, "utf8");
      } catch {
        continue; // not installed, or no such file
      }
      result.filesRead.push(src.file);
      let data: unknown;
      try {
        data = src.format === "toml" ? parseToml(text) : parseJsonc(text).value;
      } catch (e) {
        result.problems.push(`${CLIENT_LABELS[def.id]}: could not read ${src.file}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
        continue;
      }
      const maps: Array<{ map: unknown; mapPath: string[]; scope: Scope }> = [{ map: at(data, src.at), mapPath: src.at, scope: src.scope }];
      // Claude Code keeps per-project servers inside ~/.claude.json, keyed by project folder.
      if (def.id === "claude-code" && src.scope === "user" && isObj(data) && isObj(data.projects)) {
        // Only the project for this folder: Claude Code uses no other project's local servers here.
        for (const [key, proj] of Object.entries(data.projects)) if (isObj(proj) && path.resolve(key) === path.resolve(ctx.cwd)) maps.push({ map: proj.mcpServers, mapPath: ["projects", key, "mcpServers"], scope: "local" });
      }
      for (const { map, mapPath, scope } of maps) {
        for (const { name, parsed, mapPath: mp } of entriesOf(map, mapPath, src.shape, def.id)) {
          result.servers.push({
            client: def.id, scope, file: src.file, name, spec: parsed.spec, fingerprint: fingerprintOf(parsed.spec),
            entryPath: [...mp, name], format: src.format,
          });
        }
      }
    }
  }
  return result;
}

export function defaultContext(cwd = process.cwd()): DiscoverContext {
  return { home: process.env.HOME || process.env.USERPROFILE || "", cwd, platform: process.platform, env: process.env };
}

/** The entry exactly as written in the file, found by the path discovery recorded. Held in memory only. */
export function readRawEntry(s: { file: string; format: "json" | "toml"; entryPath: string[] }): Record<string, unknown> | undefined {
  try {
    const text = fs.readFileSync(s.file, "utf8");
    const data = s.format === "toml" ? parseToml(text) : parseJsonc(text).value;
    const entry = at(data, s.entryPath);
    return isObj(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}
