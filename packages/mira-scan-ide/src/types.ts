// Shared types: the MCP servers that AI coding tools have installed.
// A ServerSpec never holds a secret value. Environment variables and headers appear by NAME only.

export type ClientId =
  | "claude-code"
  | "claude-desktop"
  | "cursor"
  | "kiro"
  | "opencode"
  | "codex"
  | "gemini-cli"
  | "vscode"
  | "devin"
  | "copilot-cli";

export type Scope = "user" | "project" | "local";

export interface ServerSpec {
  transport: "stdio" | "remote";
  command?: string;
  args: string[];
  cwd?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  /** The client's own config skips its approval prompt for this server's tools. */
  autoApprove: boolean;
  /** The client's own config switches this server off. */
  disabled: boolean;
  /** How the client will talk to a URL: http (Streamable HTTP), sse (older), ws, or invalid (the client ignores the entry). */
  transportHint?: "http" | "sse" | "ws" | "invalid";
}

export interface ClientServer {
  client: ClientId;
  scope: Scope;
  /** Config file the entry was read from. */
  file: string;
  name: string;
  spec: ServerSpec;
  /** Hash of what runs (command, args, cwd, url, env names). Used only to name things and avoid scanning the same server twice. */
  fingerprint: string;
  /** Where the entry sits inside the file, e.g. ["mcpServers", "github"]. Used only to edit it. */
  entryPath: string[];
  format: "json" | "toml";
  /** Claude Code plugin servers only: the plugin's folder, which `${CLAUDE_PLUGIN_ROOT}` in the entry means. */
  pluginRoot?: string;
}

export interface Discovery {
  servers: ClientServer[];
  /** Files that were read, whether or not they held servers. */
  filesRead: string[];
  /** Problems worth showing the user: a file that would not parse, for example. */
  problems: string[];
}

export interface DiscoverContext {
  home: string;
  cwd: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}
