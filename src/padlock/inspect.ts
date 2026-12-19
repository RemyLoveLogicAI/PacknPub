import { createHash } from "node:crypto";
import path from "node:path";
import {
  handshake,
  HttpTransport,
  listTools,
  StdioTransport,
  TransportError,
  type RpcResponse,
  type ServerInfo,
  type Transport,
} from "./client.js";
import {
  CannotGenerate,
  canonicalJson,
  MAX_SCHEMA_DEPTH,
  nestingDepth,
  sampleInvalid,
  sampleValidChecked,
  unsupportedKeywords,
  validate,
} from "./schema.js";

export const REPORT_FORMAT = "packnpub-padlock-report/1";
export const SNAPSHOT_FORMAT = "packnpub-padlock-snapshot/1";
export const SCOPE_STATEMENT =
  "This report records whether the server's tools matched their own declared schemas for the checks and inputs listed, at checkedAt. " +
  "It is not a security review and does not mean the server is safe to use.";

export type CheckStatus = "pass" | "fail" | "warn" | "skip";
export type Padlock = "green" | "amber" | "red";

export interface PadlockCheck {
  kind: "surface" | "drift" | "probe-valid" | "probe-invalid" | "output";
  tool?: string;
  status: CheckStatus;
  detail: string;
  input?: unknown;
}

export interface ToolSnapshot {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

export interface Snapshot {
  format: typeof SNAPSHOT_FORMAT;
  takenAt: string;
  sha256: string;
  tools: ToolSnapshot[];
}

export type Target =
  | { transport: "stdio"; command: string; args: string[]; cwd?: string }
  | { transport: "http"; url: string; headers?: Record<string, string> };

export interface InspectOptions {
  target: Target;
  previous?: Snapshot;
  probe?: boolean;
  /** Also call tools that are not marked readOnlyHint. Only for a sandbox you own. */
  allowWrite?: boolean;
  timeoutMs?: number;
  clientVersion?: string;
  now?: () => Date;
}

export interface PadlockReport {
  format: typeof REPORT_FORMAT;
  tool: string;
  checkedAt: string;
  scope: string;
  target: Record<string, unknown>;
  server: ServerInfo;
  snapshot: { sha256: string; toolCount: number; previousSha256?: string };
  probed: boolean;
  padlock: Padlock;
  summary: Record<CheckStatus, number>;
  checks: PadlockCheck[];
  notes: string[];
  reportSha256: string;
}

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export const TOO_DEEP = { $padlock: "schema-too-deep" } as const;

export function makeSnapshot(rawTools: unknown[], takenAt: string): Snapshot {
  const tools: ToolSnapshot[] = rawTools
    .filter(isObject)
    .map((raw) => {
      // Replace any field nested deeper than MAX_SCHEMA_DEPTH with a marker before anything recurses into it.
      const t: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) t[k] = nestingDepth(v) > MAX_SCHEMA_DEPTH ? TOO_DEEP : v;
      const s: ToolSnapshot = { name: String(t.name ?? "") };
      if (typeof t.title === "string") s.title = t.title;
      if (typeof t.description === "string") s.description = t.description;
      if ("inputSchema" in t) s.inputSchema = t.inputSchema;
      if ("outputSchema" in t) s.outputSchema = t.outputSchema;
      if ("annotations" in t) s.annotations = t.annotations;
      return s;
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { format: SNAPSHOT_FORMAT, takenAt, sha256: sha(canonicalJson(tools)), tools };
}

const DIFF_FIELDS: Array<keyof ToolSnapshot> = ["title", "description", "inputSchema", "outputSchema", "annotations"];

/** Drift between two snapshots, one check per added, removed or changed tool. */
export function diffSnapshots(previous: Snapshot, current: Snapshot): PadlockCheck[] {
  const before = new Map(previous.tools.map((t) => [t.name, t]));
  const after = new Map(current.tools.map((t) => [t.name, t]));
  const checks: PadlockCheck[] = [];
  for (const [name, t] of after) {
    const old = before.get(name);
    if (!old) {
      checks.push({ kind: "drift", tool: name, status: "warn", detail: "tool added since the previous snapshot" });
      continue;
    }
    const changed = DIFF_FIELDS.filter((f) => canonicalJson(old[f]) !== canonicalJson(t[f]));
    if (changed.length > 0) {
      checks.push({ kind: "drift", tool: name, status: "warn", detail: `changed since the previous snapshot: ${changed.join(", ")}` });
    }
  }
  for (const name of before.keys()) {
    if (!after.has(name)) checks.push({ kind: "drift", tool: name, status: "warn", detail: "tool removed since the previous snapshot" });
  }
  return checks;
}

/** Static checks of what tools/list declares, without calling anything. */
export function surfaceChecks(tools: ToolSnapshot[]): PadlockCheck[] {
  const checks: PadlockCheck[] = [];
  const seen = new Set<string>();
  for (const t of tools) {
    const name = t.name;
    if (!name) {
      checks.push({ kind: "surface", status: "fail", detail: "a tool has no name" });
      continue;
    }
    if (seen.has(name)) checks.push({ kind: "surface", tool: name, status: "fail", detail: "tool name is listed more than once" });
    seen.add(name);

    const tooDeep = (["inputSchema", "outputSchema", "annotations"] as const).filter((f) => canonicalJson(t[f]) === canonicalJson(TOO_DEEP));
    if (tooDeep.length > 0) {
      checks.push({ kind: "surface", tool: name, status: "fail", detail: `${tooDeep.join(", ")} nested more than ${MAX_SCHEMA_DEPTH} levels deep; not checked` });
      continue;
    }
    const input = t.inputSchema;
    if (!isObject(input) || input.type !== "object") {
      checks.push({ kind: "surface", tool: name, status: "fail", detail: 'inputSchema is missing or is not {"type":"object"}' });
    } else {
      const props = isObject(input.properties) ? input.properties : {};
      const undeclared = (Array.isArray(input.required) ? input.required : []).filter((r) => typeof r !== "string" || !(r in props));
      if (undeclared.length > 0) {
        checks.push({ kind: "surface", tool: name, status: "warn", detail: `required but not in properties: ${undeclared.join(", ")}` });
      } else {
        checks.push({ kind: "surface", tool: name, status: "pass", detail: "inputSchema is a well-formed object schema" });
      }
    }
    if (t.outputSchema !== undefined) {
      const ok = isObject(t.outputSchema) && t.outputSchema.type === "object";
      checks.push({
        kind: "surface",
        tool: name,
        status: ok ? "pass" : "fail",
        detail: ok ? "outputSchema is an object schema" : 'outputSchema is not {"type":"object"}',
      });
    }
  }
  return checks;
}

function describeRpc(res: RpcResponse): string {
  return res.ok ? "result" : `JSON-RPC error ${res.error.code}: ${res.error.message}`.slice(0, 200);
}

async function callTool(t: Transport, name: string, args: unknown, timeoutMs: number): Promise<RpcResponse | TransportError> {
  try {
    return await t.request("tools/call", { name, arguments: args }, timeoutMs);
  } catch (err) {
    if (err instanceof TransportError) return err;
    throw err;
  }
}

function checkOutput(tool: ToolSnapshot, result: unknown): PadlockCheck {
  const r = isObject(result) ? result : {};
  if (tool.outputSchema !== undefined) {
    if (!("structuredContent" in r)) {
      return { kind: "output", tool: tool.name, status: "fail", detail: "outputSchema is declared but the result has no structuredContent" };
    }
    const errors = validate(r.structuredContent, tool.outputSchema);
    return errors.length === 0
      ? { kind: "output", tool: tool.name, status: "pass", detail: "structuredContent matches outputSchema" }
      : { kind: "output", tool: tool.name, status: "fail", detail: `structuredContent breaks outputSchema: ${errors.slice(0, 3).join("; ")}` };
  }
  const content = r.content;
  const wellFormed =
    Array.isArray(content) && content.every((c) => isObject(c) && typeof c.type === "string" && (c.type !== "text" || typeof c.text === "string"));
  return wellFormed
    ? { kind: "output", tool: tool.name, status: "pass", detail: "result content is a well-formed content array" }
    : { kind: "output", tool: tool.name, status: "fail", detail: "result content is missing or malformed" };
}

function isReadOnly(tool: ToolSnapshot): boolean {
  return isObject(tool.annotations) && tool.annotations.readOnlyHint === true;
}

async function probeTool(t: Transport, tool: ToolSnapshot, opts: InspectOptions, timeoutMs: number): Promise<PadlockCheck[]> {
  const name = tool.name;
  if (!isReadOnly(tool) && !opts.allowWrite) {
    return [{ kind: "probe-valid", tool: name, status: "skip", detail: "not called: tool is not marked readOnlyHint (use --allow-write only against a sandbox you own)" }];
  }
  if (!isObject(tool.inputSchema) || canonicalJson(tool.inputSchema) === canonicalJson(TOO_DEEP)) {
    return [{ kind: "probe-valid", tool: name, status: "skip", detail: "not called: no usable inputSchema" }];
  }

  let valid: unknown;
  try {
    valid = sampleValidChecked(tool.inputSchema);
  } catch (err) {
    if (!(err instanceof CannotGenerate)) throw err;
    return [{ kind: "probe-valid", tool: name, status: "skip", detail: `not called: could not build a schema-valid input (${err.message})` }];
  }

  const checks: PadlockCheck[] = [];
  const res = await callTool(t, name, valid, timeoutMs);
  if (res instanceof TransportError) {
    return [{ kind: "probe-valid", tool: name, status: "fail", input: valid, detail: `schema-valid input crashed or hung the server: ${res.message}` }];
  }
  if (!res.ok && res.error.code === -32602) {
    checks.push({ kind: "probe-valid", tool: name, status: "fail", input: valid, detail: `server rejected input its own schema allows (${describeRpc(res)})` });
  } else if (!res.ok) {
    checks.push({ kind: "probe-valid", tool: name, status: "warn", input: valid, detail: `schema-valid input got ${describeRpc(res)}` });
  } else if (isObject(res.result) && res.result.isError === true) {
    checks.push({ kind: "probe-valid", tool: name, status: "warn", input: valid, detail: "tool returned isError for schema-valid input (it may need real data)" });
  } else {
    checks.push({ kind: "probe-valid", tool: name, status: "pass", input: valid, detail: "accepted schema-valid input" });
    checks.push(checkOutput(tool, res.result));
  }

  for (const c of sampleInvalid(tool.inputSchema, valid)) {
    if (t.closed) {
      checks.push({ kind: "probe-invalid", tool: name, status: "skip", input: c.input, detail: `not called (${c.label}): server is no longer running` });
      continue;
    }
    const bad = await callTool(t, name, c.input, timeoutMs);
    if (bad instanceof TransportError) {
      checks.push({ kind: "probe-invalid", tool: name, status: "fail", input: c.input, detail: `${c.label}: crashed or hung the server (${bad.message})` });
    } else if (!bad.ok) {
      const clean = Number.isInteger(bad.error.code) && typeof bad.error.message === "string";
      checks.push({
        kind: "probe-invalid",
        tool: name,
        status: clean ? "pass" : "fail",
        input: c.input,
        detail: clean ? `${c.label}: rejected with a JSON-RPC error` : `${c.label}: rejected with a malformed error`,
      });
    } else if (isObject(bad.result) && bad.result.isError === true) {
      checks.push({ kind: "probe-invalid", tool: name, status: "pass", input: c.input, detail: `${c.label}: rejected with isError` });
    } else {
      checks.push({ kind: "probe-invalid", tool: name, status: "fail", input: c.input, detail: `${c.label}: accepted input its schema forbids` });
    }
  }
  return checks;
}

const SECRET_ARG = /(token|secret|password|passwd|api[-_]?key|auth|credential)/i;

/** What the report says about the target. Secrets in args, URLs and headers are never written. */
export function describeTarget(target: Target): Record<string, unknown> {
  if (target.transport === "http") {
    let url = "(invalid url)";
    try {
      const u = new URL(target.url);
      url = `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
      /* keep placeholder */
    }
    return { transport: "http", url, headerNames: Object.keys(target.headers ?? {}).sort() };
  }
  const args: string[] = [];
  let maskNext = false;
  for (const a of target.args) {
    if (maskNext) {
      args.push("[redacted]");
      maskNext = false;
    } else if (SECRET_ARG.test(a) && a.includes("=")) {
      args.push(`${a.slice(0, a.indexOf("="))}=[redacted]`);
    } else {
      if (SECRET_ARG.test(a) && a.startsWith("-")) maskNext = true;
      args.push(a);
    }
  }
  return { transport: "stdio", command: path.basename(target.command), args };
}

/** Secret values from the target (URL credentials and query values, header values, redacted args). */
export function targetSecrets(target: Target): string[] {
  const out: string[] = [];
  if (target.transport === "http") {
    try {
      const u = new URL(target.url);
      if (u.username) out.push(decodeURIComponent(u.username));
      if (u.password) out.push(decodeURIComponent(u.password));
      for (const v of u.searchParams.values()) out.push(v);
    } catch {
      /* invalid URL: nothing to collect */
    }
    out.push(...Object.values(target.headers ?? {}));
    for (const v of Object.values(target.headers ?? {})) {
      const parts = v.split(/\s+/);
      if (parts.length > 1) out.push(parts.slice(1).join(" "));
    }
  } else {
    const shown = describeTarget(target).args as string[];
    target.args.forEach((a, i) => {
      if (shown[i] === a) return;
      out.push(a.includes("=") ? a.slice(a.indexOf("=") + 1) : a);
    });
  }
  return [...new Set(out.filter((s) => s.length >= 4))].sort((a, b) => b.length - a.length);
}

/** Removes the target's secret values from text the server sent back (error messages echo requests). */
export function scrubSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[redacted]");
  return out;
}

export function hashReport(report: Omit<PadlockReport, "reportSha256"> | PadlockReport): string {
  const { reportSha256: _ignored, ...rest } = report as PadlockReport;
  return sha(canonicalJson(rest));
}

/** True when the report's reportSha256 matches its contents. */
export function verifyReportHash(report: PadlockReport): boolean {
  return typeof report.reportSha256 === "string" && report.reportSha256 === hashReport(report);
}

export function padlockFor(checks: PadlockCheck[]): Padlock {
  if (checks.some((c) => c.status === "fail")) return "red";
  if (checks.some((c) => c.status === "warn")) return "amber";
  return "green";
}

export function openTransport(target: Target): Transport {
  return target.transport === "stdio"
    ? new StdioTransport(target.command, target.args, target.cwd)
    : new HttpTransport(target.url, target.headers);
}

export async function inspect(opts: InspectOptions): Promise<{ report: PadlockReport; snapshot: Snapshot }> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const now = opts.now ?? (() => new Date());
  const transport = openTransport(opts.target);
  const notes: string[] = [];
  const checks: PadlockCheck[] = [];
  let server: ServerInfo;
  let snapshot: Snapshot;
  try {
    server = await handshake(transport, timeoutMs, opts.clientVersion ?? "0.0.0");
    const tools = await listTools(transport, timeoutMs);
    snapshot = makeSnapshot(tools, now().toISOString());
    const dropped = tools.length - snapshot.tools.length;
    if (dropped > 0) checks.push({ kind: "surface", status: "fail", detail: `tools/list returned ${dropped} entr${dropped === 1 ? "y" : "ies"} that are not tool objects` });
    if (snapshot.tools.length === 0) checks.push({ kind: "surface", status: "warn", detail: "tools/list returned no usable tools; nothing was checked" });
    checks.push(...surfaceChecks(snapshot.tools));
    if (opts.previous) {
      if (opts.previous.format !== SNAPSHOT_FORMAT) throw new Error(`previous snapshot is not ${SNAPSHOT_FORMAT}`);
      checks.push(...diffSnapshots(opts.previous, snapshot));
    } else {
      notes.push("No previous snapshot was given, so drift was not checked.");
    }
    const unsupported = new Set<string>();
    for (const t of snapshot.tools) {
      for (const k of unsupportedKeywords(t.inputSchema)) unsupported.add(k);
      for (const k of unsupportedKeywords(t.outputSchema)) unsupported.add(k);
    }
    if (unsupported.size > 0) notes.push(`Schema keywords not checked by this version: ${[...unsupported].sort().join(", ")}.`);

    if (opts.probe) {
      if (opts.allowWrite) notes.push("Tools not marked readOnlyHint were called (--allow-write).");
      for (const tool of snapshot.tools) {
        if (!tool.name) continue;
        if (transport.closed) {
          checks.push({ kind: "probe-valid", tool: tool.name, status: "skip", detail: "not called: server is no longer running" });
          continue;
        }
        checks.push(...(await probeTool(transport, tool, opts, timeoutMs)));
      }
    } else {
      notes.push("Tools were not called (no --probe), so only the declared surface was checked.");
    }
  } finally {
    await transport.close();
  }

  const secrets = targetSecrets(opts.target);
  for (const c of checks) c.detail = scrubSecrets(c.detail, secrets);
  const summary: Record<CheckStatus, number> = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const c of checks) summary[c.status]++;
  const body: Omit<PadlockReport, "reportSha256"> = {
    format: REPORT_FORMAT,
    tool: `packnpub padlock ${opts.clientVersion ?? ""}`.trim(),
    checkedAt: now().toISOString(),
    scope: SCOPE_STATEMENT,
    target: describeTarget(opts.target),
    server,
    snapshot: {
      sha256: snapshot.sha256,
      toolCount: snapshot.tools.length,
      ...(opts.previous ? { previousSha256: opts.previous.sha256 } : {}),
    },
    probed: Boolean(opts.probe),
    padlock: padlockFor(checks),
    summary,
    checks,
    notes,
  };
  return { report: { ...body, reportSha256: hashReport(body) }, snapshot };
}

const MARK: Record<CheckStatus, string> = { pass: "PASS", fail: "FAIL", warn: "WARN", skip: "SKIP" };

export function formatReport(r: PadlockReport): string {
  const who = [r.server.name, r.server.version].filter(Boolean).join(" ") || "(unnamed server)";
  const lines = [
    `packnpub padlock: ${r.padlock.toUpperCase()}  ${who}, ${r.snapshot.toolCount} tool(s), checked ${r.checkedAt}`,
    "",
  ];
  for (const c of r.checks) lines.push(`  ${MARK[c.status]}  ${c.kind.padEnd(13)} ${c.tool ? `${c.tool}: ` : ""}${c.detail}`);
  lines.push("", `  ${r.summary.pass} pass, ${r.summary.fail} fail, ${r.summary.warn} warn, ${r.summary.skip} skip`);
  for (const n of r.notes) lines.push(`  note: ${n}`);
  lines.push(`  snapshot sha256 ${r.snapshot.sha256}`, `  report sha256   ${r.reportSha256}`, "", r.scope);
  return lines.join("\n");
}
