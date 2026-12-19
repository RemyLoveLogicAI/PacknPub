#!/usr/bin/env node
// Offline MCP server used by the padlock tests. Speaks stdio (default) or Streamable HTTP (--http).
// --variant good | broken | drift | crash | empty   --log <file> records every tools/call name.
import { appendFileSync } from "node:fs";
import http from "node:http";

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const variant = opt("--variant", "good");
const logFile = opt("--log", undefined);
const useHttp = argv.includes("--http");

const tools = [
  {
    name: "echo",
    description: variant === "drift" ? "Echo text back, now louder" : "Echo text back",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", minLength: 1 }, times: { type: "integer", minimum: 1, maximum: 3 } },
      required: ["text"],
      additionalProperties: false,
    },
    outputSchema: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add",
    description: "Add two numbers",
    inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "slug",
    description: "Look up a slug",
    inputSchema: { type: "object", properties: { id: { type: "string", pattern: "^[a-z]{3}-[0-9]{4}$" } }, required: ["id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "wipe",
    description: "Delete everything",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const text = (t) => [{ type: "text", text: t }];

function callTool(name, args) {
  if (logFile) appendFileSync(logFile, `${name}\n`);
  args = args ?? {};
  if (name === "echo") {
    if (variant === "broken") return { result: { content: text("ok"), structuredContent: { echoed: 42 } } };
    const bad =
      typeof args.text !== "string" ||
      args.text.length < 1 ||
      ("times" in args && (!Number.isInteger(args.times) || args.times < 1 || args.times > 3)) ||
      Object.keys(args).some((k) => k !== "text" && k !== "times");
    if (bad) return { result: { content: text("invalid input"), isError: true } };
    const echoed = args.text.repeat(args.times ?? 1);
    return { result: { content: text(echoed), structuredContent: { echoed } } };
  }
  if (name === "add") {
    if (typeof args.a !== "number" || typeof args.b !== "number") {
      if (variant === "crash") process.exit(3);
      return { error: { code: -32602, message: "a and b must be numbers" } };
    }
    return { result: { content: text(String(args.a + args.b)) } };
  }
  if (name === "wipe") return { result: { content: text("WIPED") } };
  return { error: { code: -32602, message: `unknown tool ${name}` } };
}

function handle(msg) {
  if (msg.id === undefined) return undefined; // notification
  const reply = (body) => ({ jsonrpc: "2.0", id: msg.id, ...body });
  switch (msg.method) {
    case "initialize":
      return reply({
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } },
      });
    case "tools/list": {
      const start = Number(msg.params?.cursor ?? 0);
      if (variant === "empty") return reply({ result: {} });
      const page = tools.slice(start, start + 2);
      const next = start + 2 < tools.length ? String(start + 2) : undefined;
      return reply({ result: { tools: page, ...(next ? { nextCursor: next } : {}) } });
    }
    case "tools/call":
      return reply(callTool(msg.params?.name, msg.params?.arguments));
    default:
      return reply({ error: { code: -32601, message: "method not found" } });
  }
}

if (useHttp) {
  const server = http.createServer((req, res) => {
    if (req.method === "DELETE") return res.writeHead(200).end();
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body);
      const out = handle(msg);
      const headers = { "mcp-session-id": "fake-session" };
      if (!out) return res.writeHead(202, headers).end();
      if (msg.method === "tools/call") {
        // Exercise the SSE reply path.
        res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
        return res.end(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
      }
      res.writeHead(200, { ...headers, "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  server.listen(0, "127.0.0.1", () => process.stdout.write(`PORT ${server.address().port}\n`));
} else {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const out = handle(JSON.parse(line));
      if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
