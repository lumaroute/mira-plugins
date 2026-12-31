// Lets the REMOTE live scan reach a server that an IDE starts with a command (stdio).
//
// The bridge starts the command, listens on 127.0.0.1 only, and relays MCP messages between the scanner (over
// Streamable HTTP) and the command (over stdin/stdout). Once it is up, the scanner sees an ordinary remote server.
//
// This runs the command on this machine with the person's own permissions, exactly as their IDE would, but BEFORE
// they have approved it. That is why callers must be told, and must have been asked (see commands/clients.ts).
import * as http from "http";
import { spawn, type ChildProcess } from "child_process";
import { randomBytes, timingSafeEqual } from "crypto";
import type { AddressInfo } from "net";

export interface BridgeCommand {
  command: string;
  args: string[];
  cwd?: string;
  /** Exactly the environment the command gets. Built by the caller, never inherited wholesale. */
  env: Record<string, string>;
}

export interface Bridge {
  /** http://127.0.0.1:<port>/mcp */
  url: string;
  /** The scanner must send `Authorization: Bearer <token>`. Other local programs cannot use the bridge. */
  token: string;
  /** The last few KB the command wrote to stderr. Useful when it fails to start. */
  stderrTail(): string;
  /** Set once the command has exited. */
  exit(): { code: number | null; signal: NodeJS.Signals | null } | undefined;
  close(): Promise<void>;
}

export interface BridgeOptions {
  requestTimeoutMs?: number;
  /** Injected in tests. */
  spawnFn?: typeof spawn;
}

const MAX_BODY = 4 * 1024 * 1024;

/** Only what a program needs to start. Secrets come from the IDE entry's own env block, nothing else. */
export function baseEnv(from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keep = ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SHELL", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "NVM_DIR", "VOLTA_HOME", "PYENV_ROOT", "UV_CACHE_DIR"];
  const out: Record<string, string> = {};
  for (const k of keep) if (from[k] !== undefined) out[k] = from[k] as string;
  return out;
}

/**
 * The shell environment minus anything that looks like a credential, the rule Gemini CLI documents for the servers it
 * starts: *TOKEN*, *SECRET*, *PASSWORD*, *KEY*, *AUTH*, *CREDENTIAL*, and private-key material. A variable the entry
 * names in its own `env` block is added back by the caller, as it is in the IDE.
 */
export function sanitizedEnv(from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const secretish = /TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|CREDENTIAL|PRIVATE|CERT/i;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(from)) {
    if (v === undefined || secretish.test(k)) continue;
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(v)) continue;
    out[k] = v;
  }
  return out;
}

function tokenOk(header: string | undefined, token: string): boolean {
  const want = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header ?? "");
  return want.length === got.length && timingSafeEqual(want, got);
}

export async function startBridge(cmd: BridgeCommand, opts: BridgeOptions = {}): Promise<Bridge> {
  const timeoutMs = opts.requestTimeoutMs ?? 60_000;
  const token = randomBytes(24).toString("hex");
  const child: ChildProcess = (opts.spawnFn ?? spawn)(cmd.command, cmd.args, { cwd: cmd.cwd, env: cmd.env, stdio: ["pipe", "pipe", "pipe"], shell: false, detached: process.platform !== "win32" });
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let stderr = "";
  const pending = new Map<string, { resolve: (body: string) => void; reject: (e: Error) => void }>();

  const failAll = (why: string): void => {
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
  };
  child.on("error", (e) => {
    exited = { code: null, signal: null };
    stderr += `\n${e.message}`;
    failAll(`could not start: ${e.message}`);
  });
  child.on("exit", (code, signal) => {
    exited = { code, signal };
    failAll(`the command exited (${signal ?? `code ${code}`}) before it answered`);
  });
  child.stderr?.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString("utf8")).slice(-4096);
  });
  child.stdin?.on("error", () => {
    /* the exit handler reports this */
  });

  // Responses come back one JSON message per line. Anything else (logs, server-initiated requests) is dropped.
  let buffer = "";
  child.stdout?.on("data", (d: Buffer) => {
    buffer += d.toString("utf8");
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as { id?: unknown; method?: unknown };
        if (msg.id !== undefined && msg.method === undefined) {
          const p = pending.get(JSON.stringify(msg.id));
          if (p) {
            pending.delete(JSON.stringify(msg.id));
            p.resolve(line);
          }
        }
      } catch {
        /* not JSON: a log line on stdout */
      }
    }
  });

  const server = http.createServer((req, res) => {
    const send = (status: number, body = "", type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(body);
    };
    if (!tokenOk(req.headers.authorization, token)) return send(401, JSON.stringify({ error: "unauthorized" }));
    if (req.url?.split("?")[0] !== "/mcp") return send(404);
    if (req.method === "DELETE") return send(200);
    if (req.method !== "POST") return send(405); // no server-initiated stream: allowed by the transport spec
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        send(413);
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (res.writableEnded) return;
      let msg: { id?: unknown; method?: unknown };
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(400, JSON.stringify({ error: "invalid JSON" }));
      }
      if (Array.isArray(msg) || typeof msg !== "object" || msg === null) return send(400, JSON.stringify({ error: "batches are not supported" }));
      if (exited) return send(502, JSON.stringify({ error: `the command exited before this request` }));
      const isRequest = msg.method !== undefined && msg.id !== undefined;
      const line = JSON.stringify(msg) + "\n";
      if (!isRequest) {
        child.stdin?.write(line);
        return send(202);
      }
      const key = JSON.stringify(msg.id);
      const timer = setTimeout(() => {
        pending.delete(key);
        send(504, JSON.stringify({ error: "the command did not answer in time" }));
      }, timeoutMs);
      pending.set(key, {
        resolve: (body) => {
          clearTimeout(timer);
          send(200, body);
        },
        reject: (e) => {
          clearTimeout(timer);
          send(502, JSON.stringify({ error: e.message }));
        },
      });
      child.stdin?.write(line);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    stderrTail: () => stderr.trim(),
    exit: () => exited,
    async close() {
      failAll("closed");
      await new Promise<void>((r) => server.close(() => r()));
      if (!exited) {
        // The program may have started children of its own. It runs as the leader of its own process group, so stop the group.
        const stop = (sig: NodeJS.Signals): void => {
          try {
            if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig);
            else child.kill(sig);
          } catch {
            child.kill(sig);
          }
        };
        stop("SIGTERM");
        await new Promise<void>((r) => {
          const t = setTimeout(() => {
            stop("SIGKILL");
            r();
          }, 2000);
          child.once("exit", () => {
            clearTimeout(t);
            r();
          });
        });
      }
    },
  };
}
