import { spawn, type ChildProcess } from "node:child_process";

/** Protocol version this inspector asks for; the server's answer is recorded in the report. */
export const PROTOCOL_VERSION = "2025-06-18";

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type RpcResponse = { ok: true; result: unknown } | { ok: false; error: RpcError };

export class TransportError extends Error {}

export interface Transport {
  request(method: string, params: unknown, timeoutMs: number): Promise<RpcResponse>;
  notify(method: string, params?: unknown): Promise<void>;
  close(): Promise<void>;
  /** True once the server process or connection is gone. */
  readonly closed: boolean;
}

function toResponse(msg: Record<string, unknown>): RpcResponse {
  if (msg.error && typeof msg.error === "object") {
    const e = msg.error as Record<string, unknown>;
    return { ok: false, error: { code: Number(e.code), message: String(e.message ?? ""), data: e.data } };
  }
  return { ok: true, result: msg.result };
}

/** MCP stdio transport: newline-delimited JSON-RPC on the child's stdin/stdout. */
export class StdioTransport implements Transport {
  private child: ChildProcess;
  private nextId = 1;
  private buffer = "";
  private pending = new Map<number, (msg: Record<string, unknown>) => void>();
  private exitWaiters: Array<() => void> = [];
  closed = false;
  stderrTail = "";

  constructor(command: string, args: string[], cwd?: string) {
    this.child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true });
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr!.setEncoding("utf8");
    this.child.stderr!.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    this.child.stdin!.on("error", () => {});
    const onGone = () => {
      if (this.closed) return;
      this.closed = true;
      for (const w of this.exitWaiters.splice(0)) w();
    };
    this.child.on("exit", onGone);
    this.child.on("error", (err) => {
      this.stderrTail += `\n${err.message}`;
      onGone();
    });
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // servers sometimes log to stdout; ignore non-JSON lines
      }
      if (msg && typeof msg === "object" && "id" in msg && ("result" in msg || "error" in msg)) {
        const m = msg as Record<string, unknown>;
        const resolve = this.pending.get(Number(m.id));
        if (resolve) {
          this.pending.delete(Number(m.id));
          resolve(m);
        }
      }
    }
  }

  private write(msg: unknown) {
    if (this.closed) throw new TransportError("server process has exited");
    this.child.stdin!.write(`${JSON.stringify(msg)}\n`);
  }

  async request(method: string, params: unknown, timeoutMs: number): Promise<RpcResponse> {
    const id = this.nextId++;
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new TransportError(`no response to ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        if (this.pending.delete(id)) reject(new TransportError(`server exited while handling ${method}`));
      };
      this.exitWaiters.push(onExit);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        this.exitWaiters = this.exitWaiters.filter((w) => w !== onExit);
        resolve(toResponse(msg));
      });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    this.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    const gone = new Promise<void>((r) => this.exitWaiters.push(r));
    this.child.stdin!.end();
    const timer = setTimeout(() => this.child.kill(), 2000);
    await gone;
    clearTimeout(timer);
  }
}

/** MCP Streamable HTTP transport: POST each message; the reply is JSON or a short SSE stream. */
export class HttpTransport implements Transport {
  private nextId = 1;
  private sessionId: string | undefined;
  protocolVersion: string | undefined;
  closed = false;

  constructor(
    private url: string,
    private headers: Record<string, string> = {},
  ) {}

  private baseHeaders(): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
      ...(this.protocolVersion ? { "mcp-protocol-version": this.protocolVersion } : {}),
      ...this.headers,
    };
  }

  async request(method: string, params: unknown, timeoutMs: number): Promise<RpcResponse> {
    const id = this.nextId++;
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: this.baseHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch (err) {
      throw new TransportError(`${method} failed: ${(err as Error).message}`);
    }
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const text = await res.text();
    if (!res.ok && !text.trim().startsWith("{")) throw new TransportError(`${method}: HTTP ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    const messages = type.includes("text/event-stream") ? parseSse(text) : [safeParse(text)];
    const reply = messages.find((m) => m && typeof m === "object" && (m as Record<string, unknown>).id === id);
    if (!reply) throw new TransportError(`${method}: no JSON-RPC response with id ${id} (HTTP ${res.status})`);
    return toResponse(reply as Record<string, unknown>);
  }

  async notify(method: string, params?: unknown): Promise<void> {
    try {
      await fetch(this.url, {
        method: "POST",
        headers: this.baseHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }),
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      }).then((r) => r.text());
    } catch (err) {
      throw new TransportError(`${method} failed: ${(err as Error).message}`);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.sessionId) {
      await fetch(this.url, { method: "DELETE", headers: this.baseHeaders(), signal: AbortSignal.timeout(5000) }).catch(() => {});
    }
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function parseSse(text: string): unknown[] {
  const out: unknown[] = [];
  for (const event of text.replace(/\r\n/g, "\n").split("\n\n")) {
    const data = event
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data) out.push(safeParse(data));
  }
  return out;
}

export interface ServerInfo {
  name?: string;
  version?: string;
  protocolVersion?: string;
}

/** initialize + notifications/initialized. */
export async function handshake(t: Transport, timeoutMs: number, clientVersion: string): Promise<ServerInfo> {
  const res = await t.request(
    "initialize",
    { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "packnpub-padlock", version: clientVersion } },
    timeoutMs,
  );
  if (!res.ok) throw new TransportError(`initialize was rejected: ${res.error.message}`);
  const r = (res.result ?? {}) as Record<string, unknown>;
  const info = (r.serverInfo ?? {}) as Record<string, unknown>;
  const protocolVersion = typeof r.protocolVersion === "string" ? r.protocolVersion : undefined;
  if (t instanceof HttpTransport) t.protocolVersion = protocolVersion;
  await t.notify("notifications/initialized");
  return {
    name: typeof info.name === "string" ? info.name : undefined,
    version: typeof info.version === "string" ? info.version : undefined,
    protocolVersion,
  };
}

/** tools/list across every page. */
export async function listTools(t: Transport, timeoutMs: number, maxPages = 50): Promise<unknown[]> {
  const tools: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await t.request("tools/list", cursor ? { cursor } : {}, timeoutMs);
    if (!res.ok) throw new TransportError(`tools/list was rejected: ${res.error.message}`);
    const r = (res.result ?? {}) as Record<string, unknown>;
    if (Array.isArray(r.tools)) tools.push(...r.tools);
    cursor = typeof r.nextCursor === "string" && r.nextCursor ? r.nextCursor : undefined;
    if (!cursor) return tools;
  }
  throw new TransportError(`tools/list did not finish within ${maxPages} pages`);
}
