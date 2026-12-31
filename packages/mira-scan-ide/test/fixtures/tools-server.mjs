// A stdio MCP server whose tool list is read from a JSON file on every request, so a test can change it while it runs.
// Usage: node tools-server.mjs tools.json
import fs from "node:fs";
import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  let m;
  try { m = JSON.parse(l); } catch { return; }
  const send = (r) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...r }) + "\n");
  if (m.method === "initialize") send({ result: { protocolVersion: m.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "demo", version: "1.0.0" } } });
  else if (m.method === "tools/list") send({ result: { tools: JSON.parse(fs.readFileSync(process.argv[2], "utf8")) } });
  else if (m.id !== undefined) send({ result: {} });
});
