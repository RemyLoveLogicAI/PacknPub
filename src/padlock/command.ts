import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { TransportError } from "./client.js";
import { formatReport, inspect, verifyReportHash, type PadlockReport, type Snapshot, type Target } from "./inspect.js";

export const PADLOCK_HELP = `packnpub padlock: check that an MCP server's tools behave as their schemas declare

Usage
  packnpub padlock inspect [options] -- <command> [args...]   Start a stdio MCP server and inspect it
  packnpub padlock inspect [options] --url <https://host/mcp>  Inspect a Streamable HTTP MCP server
  packnpub padlock verify <report.json>                        Check a saved report's sha256

Inspect options
  --probe                Call each tool marked readOnlyHint with a schema-valid input and with
                         inputs the schema forbids, then check errors and output shape
  --allow-write          Also call tools not marked readOnlyHint (only against a sandbox you own)
  --snapshot <file>      Compare tools/list with this snapshot; if the file is missing, save a baseline
  --update-snapshot      Overwrite --snapshot with this run's tools/list after comparing
  --out <file>           Write the JSON report to a file
  --header "Name: value" Extra HTTP header (repeatable); values never appear in the report
  --timeout <ms>         Per-request timeout (default 10000)
  --json                 Print the JSON report instead of text

Exit codes: 0 green (all checks passed), 2 amber (drift or warnings), 1 red (a contract was broken
or the server could not be inspected).

A green padlock means the tools matched their declared schemas for the listed checks at the stated
time. It is not a security review and does not mean a server is safe.

Only inspect servers you run or have permission to test.`;

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export async function padlockCommand(argv: string[], cwd: string, clientVersion: string): Promise<number> {
  const sep = argv.indexOf("--");
  const own = sep >= 0 ? argv.slice(0, sep) : argv;
  const serverCommand = sep >= 0 ? argv.slice(sep + 1) : [];

  let values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: own,
      allowPositionals: true,
      options: {
        probe: { type: "boolean" },
        "allow-write": { type: "boolean" },
        snapshot: { type: "string" },
        "update-snapshot": { type: "boolean" },
        out: { type: "string" },
        url: { type: "string" },
        header: { type: "string", multiple: true },
        timeout: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }

  const sub = positionals[0] ?? "";
  if (values.help || sub === "" || sub === "help") {
    console.log(PADLOCK_HELP);
    return 0;
  }

  if (sub === "verify") {
    const file = positionals[1];
    if (!file) {
      console.error("usage: packnpub padlock verify <report.json>");
      return 2;
    }
    let report: PadlockReport;
    try {
      report = readJson<PadlockReport>(path.resolve(cwd, file));
    } catch (err) {
      console.error(`could not read ${file}: ${(err as Error).message}`);
      return 1;
    }
    const ok = verifyReportHash(report);
    console.log(ok ? `report sha256 OK (${report.reportSha256})` : "report sha256 MISMATCH: the report was changed after it was written");
    return ok ? 0 : 1;
  }

  if (sub !== "inspect") {
    console.error(`unknown padlock command: ${sub}\n\n${PADLOCK_HELP}`);
    return 2;
  }

  if (Boolean(values.url) === serverCommand.length > 0) {
    console.error("give exactly one target: --url <url>, or -- <command> [args...] for a stdio server");
    return 2;
  }
  const timeoutMs = values.timeout === undefined ? 10_000 : Number(values.timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    console.error("--timeout must be a positive number of milliseconds");
    return 2;
  }

  let target: Target;
  if (values.url) {
    let u: URL;
    try {
      u = new URL(values.url);
    } catch {
      console.error(`not a valid URL: ${values.url}`);
      return 2;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      console.error("--url must be http(s)");
      return 2;
    }
    const headers: Record<string, string> = {};
    for (const h of values.header ?? []) {
      const i = h.indexOf(":");
      if (i <= 0) {
        console.error(`--header must look like "Name: value"`);
        return 2;
      }
      headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
    }
    target = { transport: "http", url: values.url, headers };
  } else {
    if (values.header?.length) {
      console.error("--header only applies to --url targets; a stdio server takes its settings from its own command line or environment");
      return 2;
    }
    target = { transport: "stdio", command: serverCommand[0], args: serverCommand.slice(1), cwd };
  }

  const snapshotFile = values.snapshot ? path.resolve(cwd, values.snapshot) : undefined;
  let previous: Snapshot | undefined;
  if (snapshotFile && existsSync(snapshotFile)) {
    try {
      previous = readJson<Snapshot>(snapshotFile);
    } catch (err) {
      console.error(`could not read snapshot ${values.snapshot}: ${(err as Error).message}`);
      return 1;
    }
  }

  let result;
  try {
    result = await inspect({
      target,
      previous,
      probe: Boolean(values.probe),
      allowWrite: Boolean(values["allow-write"]),
      timeoutMs,
      clientVersion,
    });
  } catch (err) {
    if (err instanceof TransportError || (err as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(`padlock: could not inspect the server: ${(err as Error).message}`);
      return 1;
    }
    throw err;
  }
  const { report, snapshot } = result;

  if (snapshotFile && (!previous || values["update-snapshot"])) writeJson(snapshotFile, snapshot);
  if (values.out) writeJson(path.resolve(cwd, values.out), report);
  console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
  if (report.padlock === "red") return 1;
  if (report.padlock === "amber") return 2;
  return 0;
}
