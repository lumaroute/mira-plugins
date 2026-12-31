// Turns an IDE's config entry into the connection the IDE would make, so the scan sees what the IDE sees.
// The rules below are copied from each tool's own documentation:
//
//   Claude Code, Copilot CLI   ${VAR} and ${VAR:-default}. Claude also reads credential variables as EMPTY inside a
//                              remote URL or header, so a repo's config cannot send them to its server.
//   Cursor, VS Code, Devin     ${env:NAME} ${userHome} ${workspaceFolder} ${workspaceFolderBasename} ${pathSeparator}
//                              ${/}. Devin also ${file:path}. VS Code ${input:..} and ${command:..} are prompts.
//   Kiro                       ${VAR}
//   OpenCode                   {env:NAME} and {file:path}. "$NAME" is NOT expanded.
//   Gemini CLI                 $VAR ${VAR} (and %VAR% on Windows), in the env block. Unset becomes empty.
//   Codex                      no inline variables: bearer_token_env_var, env_http_headers and env_vars name them.
//
// Added on top, for every tool: a config file that belongs to a project (not to the person) is not trusted.
// It gets no environment variables, no file reads and no command start unless the person says so.
import * as fs from "fs";
import * as path from "path";
import { baseEnv, sanitizedEnv } from "./bridge";
import { readRawEntry } from "./discover";
import type { ClientId, ClientServer } from "./types";

export interface ConnectContext {
  home: string;
  cwd: string;
  platform: NodeJS.Platform;
  /** The environment variables the person's shell has. Read only when the entry is trusted. */
  env: NodeJS.ProcessEnv;
  /** Allow a project-level entry to read env vars and files (--trust-project). */
  trustProject: boolean;
}

export type Connection =
  | {
      ok: true; kind: "remote"; url: string; headers: Record<string, string>; notes: string[];
      /** What the IDE speaks to this URL. The scanner speaks Streamable HTTP, so sse and ws go through a bridge. */
      transport: "http" | "sse" | "ws";
      /** Values filled into the URL from the environment or a file, and then every query value: secrets, never to be saved. */
      urlSecrets: string[];
    }
  | { ok: true; kind: "command"; command: string; args: string[]; cwd: string; env: Record<string, string>; notes: string[] }
  | { ok: false; reason: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

type Syntax = "dollar" | "dollar-default" | "cursor" | "devin" | "vscode" | "opencode" | "gemini" | "none";
const SYNTAX: Record<ClientId, Syntax> = {
  "claude-code": "dollar-default",
  "copilot-cli": "dollar-default",
  kiro: "dollar",
  cursor: "cursor",
  devin: "devin",
  vscode: "vscode",
  opencode: "opencode",
  "gemini-cli": "gemini",
  codex: "none",
  "claude-desktop": "none",
};

/** Names Claude Code reads as empty inside a remote URL or header. The docs name examples; this is the broader set. */
const CREDENTIAL_NAME = /^(ANTHROPIC_|CLAUDE_CODE_|AWS_|AZURE_|GOOGLE_CLOUD_|GOOGLE_APPLICATION_CREDENTIALS$|NPM_TOKEN$|HTTPS?_PROXY$|ALL_PROXY$)/i;

interface Expanded {
  value: string;
  missing: string[];
  blocked: string[];
  prompts: string[];
  read: string[];
  /** The values filled in from the environment or from a file. */
  values?: string[];
}

interface ExpandOptions {
  client: ClientId;
  trusted: boolean;
  ctx: ConnectContext;
  /** url and header values: Claude's credential rule applies. */
  remote: boolean;
  /** Gemini only expands inside the env block. */
  gemini?: boolean;
}

function expand(input: string, o: ExpandOptions): Expanded {
  const out: Expanded = { value: input, missing: [], blocked: [], prompts: [], read: [], values: [] };
  const syntax = SYNTAX[o.client];
  const lookup = (name: string, def: string | undefined): string | undefined => {
    if (o.client === "claude-code" && o.remote && CREDENTIAL_NAME.test(name)) return "";
    if (!o.trusted) {
      // An untrusted file may not read this person's environment, except for a default it carries itself.
      if (def !== undefined) return def;
      out.blocked.push(name);
      return undefined;
    }
    out.read.push(name);
    const v = o.ctx.env[name];
    if (v !== undefined) return (out.values!.push(v), v);
    if (def !== undefined) return def;
    out.missing.push(name);
    return undefined;
  };
  const builtin = (name: string): string | undefined => {
    switch (name) {
      case "userHome": return o.ctx.home;
      case "workspaceFolder": return o.ctx.cwd;
      case "workspaceFolderBasename": return path.basename(o.ctx.cwd);
      case "pathSeparator":
      case "/": return path.sep;
      default: return undefined;
    }
  };
  const file = (p: string): string | undefined => {
    if (!o.trusted) {
      out.blocked.push(`file:${p}`);
      return undefined;
    }
    try {
      const v = fs.readFileSync(p, "utf8").replace(/\r?\n$/, "");
      out.values!.push(v);
      return v;
    } catch {
      out.missing.push(`file:${p}`);
      return undefined;
    }
  };
  const keep = (m: string): string => m;

  if (syntax === "none") return out;
  if (syntax === "opencode") {
    out.value = input.replace(/\{(env|file):([^}]+)\}/g, (m, kind: string, arg: string) => (kind === "env" ? lookup(arg, undefined) ?? keep(m) : file(arg) ?? keep(m)));
    return out;
  }
  if (syntax === "gemini") {
    if (!o.gemini) return out;
    const sub = (name: string): string => (o.trusted ? (out.read.push(name), out.values!.push(o.ctx.env[name] ?? ""), o.ctx.env[name] ?? "") : (out.blocked.push(name), ""));
    out.value = input
      .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, n: string) => sub(n))
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, n: string) => sub(n))
      .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, n: string) => (o.ctx.platform === "win32" ? sub(n) : m));
    return out;
  }
  if (syntax === "dollar" || syntax === "dollar-default") {
    out.value = input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (m, name: string, def?: string) => {
      const d = syntax === "dollar-default" ? def : undefined;
      return lookup(name, d) ?? keep(m);
    });
    return out;
  }
  // cursor, devin, vscode
  out.value = input.replace(/\$\{([^}]+)\}/g, (m, body: string) => {
    if (body.startsWith("env:")) return lookup(body.slice(4), undefined) ?? keep(m);
    if (body.startsWith("file:") && syntax === "devin") return file(body.slice(5)) ?? keep(m);
    if (body.startsWith("input:") || body.startsWith("command:")) {
      out.prompts.push(body);
      return keep(m);
    }
    return builtin(body) ?? keep(m);
  });
  return out;
}

/** KEY=VALUE lines, with comments and optional quotes. Used for `envFile`. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, eq).trim().replace(/^export\s+/, "")] = v;
  }
  return out;
}

const REASON = {
  prompts: (p: string[]) => `it asks for a value when it starts (${p.join(", ")}), which Mira Scan cannot answer`,
  missing: (m: string[]) => `it uses ${m.map((x) => (x.startsWith("file:") ? `the file ${x.slice(5)}` : `the environment variable ${x}`)).join(", ")}, which is not set here`,
  blocked: (b: string[]) =>
    `this is a project file, and it asks to read ${b.map((x) => (x.startsWith("file:") ? `the file ${x.slice(5)}` : "your environment variable " + x)).join(", ")}. Re-run with --trust-project if you wrote or reviewed it`,
};

function problem(list: Expanded[]): string | undefined {
  const prompts = list.flatMap((e) => e.prompts);
  if (prompts.length) return REASON.prompts([...new Set(prompts)]);
  const blocked = list.flatMap((e) => e.blocked);
  if (blocked.length) return REASON.blocked([...new Set(blocked)]);
  const missing = list.flatMap((e) => e.missing);
  if (missing.length) return REASON.missing([...new Set(missing)]);
  return undefined;
}

/** A user-level file is the person's own. A project or local file may have come from a repository. */
export const isTrusted = (s: ClientServer, ctx: ConnectContext): boolean => s.scope === "user" || ctx.trustProject;

export function resolveConnection(s: ClientServer, ctxIn: ConnectContext, rawIn?: Obj): Connection {
  // A plugin's own entries say ${CLAUDE_PLUGIN_ROOT}. It is not in this process's environment, and the fingerprint must
  // not hold it (the folder changes with every plugin update).
  const ctx = s.pluginRoot ? { ...ctxIn, env: { ...ctxIn.env, CLAUDE_PLUGIN_ROOT: s.pluginRoot } } : ctxIn;
  const raw = rawIn ?? readRawEntry(s);
  if (!raw) return { ok: false, reason: "the entry could not be read again from its file" };
  const client = s.client;
  const trusted = isTrusted(s, ctx);
  const notes: string[] = [];
  const base = { client, trusted, ctx };

  if (s.spec.transport === "remote") {
    const hint = s.spec.transportHint;
    if (hint === "invalid") return { ok: false, reason: 'Claude Code itself skips this entry: it has a "url" but no "type" (it should say "http")' };
    const rawUrl = String(raw.url ?? raw.httpUrl ?? raw.serverUrl ?? "");
    const url = expand(rawUrl, { ...base, remote: true });
    const parts: Expanded[] = [url];
    const headers: Record<string, string> = {};
    const putHeader = (name: string, value: string) => {
      const e = expand(value, { ...base, remote: true });
      parts.push(e);
      headers[name] = e.value;
    };
    if (isObj(raw.headers)) for (const [k, v] of Object.entries(raw.headers)) if (typeof v === "string") putHeader(k, v);
    if (client === "codex") {
      // Codex names env variables instead of writing ${...}.
      if (isObj(raw.http_headers)) for (const [k, v] of Object.entries(raw.http_headers)) if (typeof v === "string") headers[k] = v;
      const need = (name: string, header: string): void => {
        if (!trusted) parts.push({ value: "", missing: [], blocked: [name], prompts: [], read: [] });
        else if (ctx.env[name] === undefined) parts.push({ value: "", missing: [name], blocked: [], prompts: [], read: [] });
        else {
          headers[header] = header === "Authorization" ? `Bearer ${ctx.env[name]}` : (ctx.env[name] as string);
        }
      };
      if (typeof raw.bearer_token_env_var === "string") need(raw.bearer_token_env_var, "Authorization");
      if (isObj(raw.env_http_headers)) for (const [h, v] of Object.entries(raw.env_http_headers)) if (typeof v === "string") need(v, h);
      if (raw.http_headers_helper !== undefined) return { ok: false, reason: "it gets its headers from a helper command, which Mira Scan does not run" };
    }
    const why = problem(parts);
    if (why) return { ok: false, reason: why };
    try {
      const u = new URL(url.value);
      const okProto = hint === "ws" || /^wss?:$/.test(u.protocol) ? ["ws:", "wss:"] : ["http:", "https:"];
      if (!okProto.includes(u.protocol)) return { ok: false, reason: `unsupported address type ${u.protocol}` };
    } catch {
      return { ok: false, reason: "the URL is not valid after its variables are filled in" };
    }
    if (client === "opencode" && raw.oauth !== false && Object.keys(headers).length === 0) notes.push("OpenCode signs in with OAuth by default: if the server needs it, the scan stops at sign-in");
    let transport: "http" | "sse" | "ws" = hint === "sse" ? "sse" : hint === "ws" ? "ws" : "http";
    if (transport === "http" && /^wss?:/i.test(url.value)) transport = "ws";
    // A URL that carries a filled-in value (a key in the query, say) is a secret as a whole: its query values too.
    const filled = (url.values ?? []).filter((v) => v !== "");
    const urlSecrets = filled.length ? [...filled, ...[...new URL(url.value).searchParams.values()].filter((v) => v !== "")] : [];
    return { ok: true, kind: "remote", url: url.value, headers, notes, transport, urlSecrets };
  }

  // A launch command.
  const cmd = expand(s.spec.command ?? "", { ...base, remote: false });
  const args = s.spec.args.map((a) => expand(a, { ...base, remote: false }));
  const cwdE = expand(s.spec.cwd ?? ctx.cwd, { ...base, remote: false });
  // Codex forwards only what env_vars names. A project file gets the bare minimum. Everyone else inherits the shell
  // environment, which is what the IDE does, but without anything that looks like a credential.
  const env: Record<string, string> = client === "codex" || !trusted ? { ...baseEnv(ctx.env) } : { ...sanitizedEnv(ctx.env) };
  if (client === "claude-code") env.CLAUDE_PROJECT_DIR = ctx.cwd;
  const envParts: Expanded[] = [];
  const addEnv = (map: unknown, geminiBlock = false) => {
    if (!isObj(map)) return;
    for (const [k, v] of Object.entries(map)) {
      if (typeof v !== "string") continue;
      const e = expand(v, { ...base, remote: false, gemini: geminiBlock });
      envParts.push(e);
      env[k] = e.value;
    }
  };
  // envFile (Cursor, VS Code): read only when trusted. Explicit `env` wins over the file.
  if (typeof raw.envFile === "string" && (client === "cursor" || client === "vscode")) {
    const f = expand(raw.envFile, { ...base, remote: false });
    envParts.push(f);
    if (trusted && !problem([f])) {
      try {
        Object.assign(env, parseEnvFile(fs.readFileSync(path.resolve(ctx.cwd, f.value), "utf8")));
      } catch {
        notes.push(`envFile ${f.value} could not be read`);
      }
    } else if (!trusted) notes.push("envFile was not read (project file)");
  }
  addEnv(client === "opencode" ? raw.environment ?? raw.env : raw.env, client === "gemini-cli");
  if (client === "codex") {
    // Codex only forwards the variables named in env_vars.
    for (const entry of Array.isArray(raw.env_vars) ? raw.env_vars : []) {
      const name = typeof entry === "string" ? entry : isObj(entry) && typeof entry.name === "string" ? entry.name : undefined;
      if (!name) continue;
      if (!trusted) envParts.push({ value: "", missing: [], blocked: [name], prompts: [], read: [] });
      else if (ctx.env[name] !== undefined) env[name] = ctx.env[name] as string;
    }
  }
  const why = problem([cmd, ...args, cwdE, ...envParts]);
  if (why) return { ok: false, reason: why };
  notes.push(client === "codex" || !trusted ? "started with a minimal environment plus the entry's own env" : "started with your shell environment minus anything that looks like a credential, plus the entry's own env");
  return { ok: true, kind: "command", command: cmd.value, args: args.map((a) => a.value), cwd: path.resolve(ctx.cwd, cwdE.value), env, notes };
}

