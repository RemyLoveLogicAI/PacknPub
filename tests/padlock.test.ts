import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.js";
import { parseSse } from "../src/padlock/client.js";
import {
  describeTarget,
  diffSnapshots,
  inspect,
  makeSnapshot,
  verifyReportHash,
  type PadlockReport,
  type Target,
} from "../src/padlock/inspect.js";
import {
  CannotGenerate,
  MAX_SCHEMA_DEPTH,
  nestingDepth,
  sampleInvalid,
  sampleValid,
  sampleValidChecked,
  unsupportedKeywords,
  validate,
} from "../src/padlock/schema.js";
import { scrubSecrets, surfaceChecks, targetSecrets } from "../src/padlock/inspect.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-mcp-server.mjs");
const stdio = (...extra: string[]): Target => ({ transport: "stdio", command: process.execPath, args: [FIXTURE, ...extra] });

let dir: string;
const children: ChildProcess[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "packnpub-padlock-"));
});
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const byTool = (r: PadlockReport, tool: string) => r.checks.filter((c) => c.tool === tool);

describe("padlock schema subset", () => {
  const schema = {
    type: "object",
    properties: { text: { type: "string", minLength: 1 }, times: { type: "integer", minimum: 1, maximum: 3 } },
    required: ["text"],
    additionalProperties: false,
  };

  it("validates types, bounds, required and extra properties", () => {
    expect(validate({ text: "hi", times: 2 }, schema)).toEqual([]);
    expect(validate({ times: 2 }, schema).join()).toMatch(/missing required property "text"/);
    expect(validate({ text: "hi", times: 9 }, schema).join()).toMatch(/above maximum 3/);
    expect(validate({ text: "hi", extra: 1 }, schema).join()).toMatch(/unexpected property "extra"/);
    expect(validate({ text: 5 }, schema).join()).toMatch(/expected string, got integer/);
    expect(validate(1.5, { type: "integer" }).length).toBe(1);
    expect(validate("b", { anyOf: [{ const: "a" }, { const: "b" }] })).toEqual([]);
  });

  it("builds a valid input and inputs the schema forbids", () => {
    const valid = sampleValid(schema);
    expect(validate(valid, schema)).toEqual([]);
    const invalid = sampleInvalid(schema, valid);
    expect(invalid.length).toBe(2);
    for (const c of invalid) expect(validate(c.input, schema).length).toBeGreaterThan(0);
  });

  it("refuses to guess a value for a pattern with no example", () => {
    expect(() => sampleValid({ type: "object", properties: { id: { type: "string", pattern: "^x" } }, required: ["id"] })).toThrow(
      CannotGenerate,
    );
    expect(sampleValid({ type: "string", pattern: "^x", examples: ["xyz"] })).toBe("xyz");
  });
});

describe("padlock schema edge cases", () => {
  it("never hands back an input the schema rejects (allOf, bad defaults)", () => {
    const allOf = { type: "object", allOf: [{ required: ["path"], properties: { path: { type: "string" } } }] };
    expect(() => sampleValidChecked(allOf)).toThrow(CannotGenerate);
    expect(() => sampleValidChecked({ type: "string", minLength: 5, default: "ab" })).toThrow(CannotGenerate);
    expect(sampleValidChecked({ type: "object", properties: { n: { type: "integer" } }, required: ["n"] })).toEqual({ n: 1 });
  });

  it("reports tuple-form items as unchecked", () => {
    expect(unsupportedKeywords({ type: "array", items: [{ type: "string" }] })).toContain("items (tuple form)");
  });

  it("measures nesting without recursion and fails over-deep schemas instead of crashing", () => {
    let deep: Record<string, unknown> = { type: "object" };
    for (let i = 0; i < 20_000; i++) deep = { type: "object", properties: { a: deep } };
    expect(nestingDepth(deep)).toBeGreaterThan(MAX_SCHEMA_DEPTH);
    const snap = makeSnapshot([{ name: "deep", inputSchema: deep }], "t");
    const checks = surfaceChecks(snap.tools);
    expect(checks).toEqual([expect.objectContaining({ tool: "deep", status: "fail", detail: expect.stringMatching(/nested more than/) })]);
  });

  it("scrubs secrets the server echoes back", () => {
    const target: Target = { transport: "http", url: "https://u:pw12345@host/mcp?key=sekret99", headers: { authorization: "Bearer tok-abc123" } };
    const secrets = targetSecrets(target);
    expect(scrubSecrets("bad param key=sekret99 with Bearer tok-abc123 from pw12345", secrets)).toBe(
      "bad param key=[redacted] with [redacted] from [redacted]",
    );
    const st = targetSecrets({ transport: "stdio", command: "node", args: ["s.js", "--api-key", "abcd1234", "TOKEN=zz9988"] });
    expect(st.sort()).toEqual(["abcd1234", "zz9988"]);
  });
});

describe("padlock inspect over stdio", () => {
  it("gives a well-behaved server a green padlock and never calls write tools", async () => {
    const log = path.join(dir, "calls.log");
    const { report } = await inspect({ target: stdio("--log", log), probe: true, clientVersion: "test" });
    expect(report.padlock).toBe("green");
    expect(report.server).toMatchObject({ name: "fake-mcp", version: "1.0.0" });
    expect(report.snapshot.toolCount).toBe(4); // read across two tools/list pages
    expect(report.summary.fail).toBe(0);
    expect(byTool(report, "echo").map((c) => `${c.kind}:${c.status}`)).toEqual([
      "surface:pass",
      "surface:pass",
      "probe-valid:pass",
      "output:pass",
      "probe-invalid:pass",
      "probe-invalid:pass",
    ]);
    expect(byTool(report, "slug").find((c) => c.kind === "probe-valid")?.status).toBe("skip");
    expect(byTool(report, "wipe").find((c) => c.kind === "probe-valid")?.detail).toMatch(/not marked readOnlyHint/);
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    expect(calls).not.toContain("wipe");
    expect(calls).toContain("echo");
    expect(report.scope).toMatch(/not a security review/);
    expect(verifyReportHash(report)).toBe(true);
  });

  it("calls write tools only with allowWrite", async () => {
    const log = path.join(dir, "calls.log");
    await inspect({ target: stdio("--log", log), probe: true, allowWrite: true });
    expect(readFileSync(log, "utf8").split("\n")).toContain("wipe");
  });

  it("does not give an empty tools/list a green padlock", async () => {
    const { report } = await inspect({ target: stdio("--variant", "empty") });
    expect(report.padlock).toBe("amber");
    expect(report.checks[0].detail).toMatch(/no usable tools/);
  });

  it("checks only the declared surface without --probe", async () => {
    const log = path.join(dir, "calls.log");
    const { report } = await inspect({ target: stdio("--log", log) });
    expect(report.padlock).toBe("green");
    expect(report.probed).toBe(false);
    expect(report.checks.every((c) => c.kind === "surface")).toBe(true);
    expect(existsSync(log)).toBe(false);
    expect(report.notes.join(" ")).toMatch(/not called/);
  });

  it("turns red when a tool accepts forbidden input and breaks its outputSchema", async () => {
    const { report } = await inspect({ target: stdio("--variant", "broken"), probe: true });
    expect(report.padlock).toBe("red");
    const echo = byTool(report, "echo");
    expect(echo.find((c) => c.kind === "output")).toMatchObject({ status: "fail" });
    expect(echo.find((c) => c.kind === "output")?.detail).toMatch(/expected string, got integer/);
    expect(echo.filter((c) => c.kind === "probe-invalid").every((c) => c.status === "fail")).toBe(true);
  });

  it("reports a crash on invalid input and stops calling a dead server", async () => {
    const { report } = await inspect({ target: stdio("--variant", "crash"), probe: true, timeoutMs: 5000 });
    expect(report.padlock).toBe("red");
    expect(byTool(report, "add").some((c) => c.status === "fail" && /crashed or hung/.test(c.detail))).toBe(true);
    expect(byTool(report, "echo").find((c) => c.kind === "probe-valid")?.detail).toMatch(/no longer running/);
  });

  it("flags drift against a previous snapshot as amber", async () => {
    const first = await inspect({ target: stdio() });
    const second = await inspect({ target: stdio("--variant", "drift"), previous: first.snapshot });
    expect(second.report.padlock).toBe("amber");
    expect(second.report.snapshot.previousSha256).toBe(first.snapshot.sha256);
    expect(byTool(second.report, "echo").find((c) => c.kind === "drift")?.detail).toMatch(/description/);
  });

  it("fails cleanly when the server command does not exist", async () => {
    await expect(
      inspect({ target: { transport: "stdio", command: path.join(dir, "no-such-server"), args: [] }, timeoutMs: 3000 }),
    ).rejects.toThrow();
  });
});

describe("padlock inspect over Streamable HTTP", () => {
  async function startHttp(): Promise<string> {
    const child = spawn(process.execPath, [FIXTURE, "--http"], { stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    const port = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout!.on("data", (c: Buffer) => {
        out += c.toString();
        const m = out.match(/PORT (\d+)/);
        if (m) resolve(m[1]);
      });
      child.on("exit", () => reject(new Error("fixture exited")));
    });
    return `http://127.0.0.1:${port}/mcp?key=sekret`;
  }

  it("inspects over HTTP (JSON and SSE replies) without leaking the query or header values", async () => {
    const url = await startHttp();
    const { report } = await inspect({
      target: { transport: "http", url, headers: { authorization: "Bearer sekret" } },
      probe: true,
    });
    expect(report.padlock).toBe("green");
    expect(report.target).toEqual({ transport: "http", url: expect.stringMatching(/\/mcp$/), headerNames: ["authorization"] });
    expect(JSON.stringify(report)).not.toContain("sekret");
  });
});

describe("padlock helpers", () => {
  it("parses SSE streams", () => {
    expect(parseSse('event: message\ndata: {"id":1}\n\ndata: {"id":2}\n\n')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("redacts secret-looking stdio args", () => {
    const t = describeTarget({ transport: "stdio", command: "/usr/bin/node", args: ["s.js", "--api-key", "abc", "TOKEN=xyz", "--port", "1"] });
    expect(t).toEqual({ transport: "stdio", command: "node", args: ["s.js", "--api-key", "[redacted]", "TOKEN=[redacted]", "--port", "1"] });
  });

  it("diffs added, removed and changed tools", () => {
    const a = makeSnapshot([{ name: "x", inputSchema: { type: "object" } }, { name: "y" }], "t");
    const b = makeSnapshot([{ name: "x", inputSchema: { type: "object", properties: {} } }, { name: "z" }], "t");
    const details = diffSnapshots(a, b).map((c) => `${c.tool}:${c.detail}`);
    expect(details).toEqual([
      "x:changed since the previous snapshot: inputSchema",
      "z:tool added since the previous snapshot",
      "y:tool removed since the previous snapshot",
    ]);
  });
});

describe("packnpub padlock CLI", () => {
  it("inspects, saves a baseline snapshot and a report, then verifies the report hash", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await run(
      ["padlock", "inspect", "--probe", "--snapshot", "padlock.snapshot.json", "--out", "report.json", "--", process.execPath, FIXTURE],
      dir,
    );
    expect(code).toBe(0);
    expect(out.mock.calls.flat().join("\n")).toMatch(/packnpub padlock: GREEN/);
    expect(existsSync(path.join(dir, "padlock.snapshot.json"))).toBe(true);
    expect(await run(["padlock", "verify", "report.json"], dir)).toBe(0);

    const report = JSON.parse(readFileSync(path.join(dir, "report.json"), "utf8"));
    report.padlock = "green";
    report.summary.fail = 0;
    report.checkedAt = "2000-01-01T00:00:00.000Z";
    writeFileSync(path.join(dir, "tampered.json"), JSON.stringify(report));
    expect(await run(["padlock", "verify", "tampered.json"], dir)).toBe(1);

    const drift = await run(["padlock", "inspect", "--json", "--snapshot", "padlock.snapshot.json", "--", process.execPath, FIXTURE, "--variant", "drift"], dir);
    expect(drift).toBe(2);
  });

  it("exits 1 on a red padlock", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await run(["padlock", "inspect", "--probe", "--", process.execPath, FIXTURE, "--variant", "broken"], dir)).toBe(1);
  });

  it("rejects --header for a stdio server", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run(["padlock", "inspect", "--header", "Authorization: x", "--", process.execPath, FIXTURE], dir)).toBe(2);
    expect(err.mock.calls.flat().join("\n")).toMatch(/only applies to --url/);
  });

  it("rejects a missing or doubled target", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run(["padlock", "inspect"], dir)).toBe(2);
    expect(await run(["padlock", "inspect", "--url", "http://127.0.0.1:1/mcp", "--", "node", "x.js"], dir)).toBe(2);
    expect(err.mock.calls.flat().join("\n")).toMatch(/exactly one target/);
  });

  it("returns 1 when the server cannot be reached", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run(["padlock", "inspect", "--timeout", "2000", "--", path.join(dir, "missing-server")], dir)).toBe(1);
  });
});
