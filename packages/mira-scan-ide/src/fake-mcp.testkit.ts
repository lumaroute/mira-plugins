// A small Streamable HTTP MCP server for tests. Its tool list can be changed while it runs.
import * as http from "http";
import type { AddressInfo } from "net";

export interface FakeOptions {
  tools: Array<Record<string, unknown>>;
  instructions?: string;
  /** Tools per page; the list is split with nextCursor. */
  pageSize?: number;
  /** Answer with text/event-stream instead of JSON. */
  sse?: boolean;
  sessionId?: string;
  /** Answer every request with this status. */
  status?: number;
  /** Wait this long before answering a tools/list. */
  delayMs?: number;
  /** Do not declare the tools capability, and answer tools/list with this error code. */
  noToolsCode?: number;
  /** Always send the same cursor. */
  loopCursor?: boolean;
  /** Never answer initialize. */
  hang?: boolean;
}

export interface Fake {
  url: string;
  opts: FakeOptions;
  requests: Array<{ method: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> | undefined }>;
  close(): Promise<void>;
}

export async function startFake(opts: FakeOptions): Promise<Fake> {
  const requests: Fake["requests"] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      let body: Record<string, unknown> | undefined;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = undefined;
      }
      requests.push({ method: req.method ?? "", headers: req.headers, body });
      if (opts.status) {
        res.writeHead(opts.status);
        return void res.end("no");
      }
      if (req.method === "DELETE") return void res.writeHead(200).end();
      if (!body || body.id === undefined) return void res.writeHead(202).end();
      const id = body.id;
      const send = (payload: Record<string, unknown>): void => {
        const msg = JSON.stringify({ jsonrpc: "2.0", id, ...payload });
        const headers: Record<string, string> = opts.sessionId && body?.method === "initialize" ? { "mcp-session-id": opts.sessionId } : {};
        if (opts.sse) {
          res.writeHead(200, { "content-type": "text/event-stream", ...headers });
          res.write(`event: message\ndata: ${msg}\n\n`); // the stream stays open, like some real servers
        } else {
          res.writeHead(200, { "content-type": "application/json", ...headers });
          res.end(msg);
        }
      };
      if (body.method === "initialize") {
        if (opts.hang) return;
        return send({ result: { protocolVersion: "2025-06-18", capabilities: opts.noToolsCode ? {} : { tools: {} }, serverInfo: { name: "fake", version: "1" }, ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}) } });
      }
      if (body.method === "tools/list") {
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        if (opts.noToolsCode) return send({ error: { code: opts.noToolsCode, message: "Method not found" } });
        const params = (body.params ?? {}) as { cursor?: string };
        const size = (opts.pageSize ?? opts.tools.length) || 1;
        const start = params.cursor ? Number(params.cursor) : 0;
        const next = start + size;
        return send({ result: { tools: opts.tools.slice(start, next), ...(opts.loopCursor ? { nextCursor: "0" } : next < opts.tools.length ? { nextCursor: String(next) } : {}) } });
      }
      send({ result: {} });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return { url, opts, requests, close: () => new Promise<void>((r) => (server.closeAllConnections?.(), server.close(() => r()))) };
}

export const tool = (name: string, description = `${name} tool`, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ name, description, inputSchema: { type: "object", properties: {} }, ...extra });
