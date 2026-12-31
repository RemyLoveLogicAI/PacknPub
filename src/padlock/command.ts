import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { parseArgs } from "node:util";
import { writeAtomic } from "../init.js";
import { TransportError } from "./client.js";
import { describeTarget, formatReport, inspect, verifyReportHash, REPORT_FORMAT, type PadlockReport, type Snapshot, type Target } from "./inspect.js";
import {
  compareOutcomes,
  createReceipt,
  generateSigningKey,
  loadPrivateKey,
  parseReceipts,
  readReceiptLog,
  ReceiptError,
  trustedKeyId,
  verifyChain,
  type Receipt,
} from "./receipt.js";
import { canonicalJson } from "./schema.js";

export const PADLOCK_HELP = `packnpub padlock: check that an MCP server's tools behave as their schemas declare

Usage
  packnpub padlock inspect [options] -- <command> [args...]   Start a stdio MCP server and inspect it
  packnpub padlock inspect [options] --url <https://host/mcp>  Inspect a Streamable HTTP MCP server
  packnpub padlock keygen [--out <prefix>]                     Make an Ed25519 key pair for signing receipts
  packnpub padlock verify <file> [--trusted-key <pub.pem|id>]  Check a report, a receipt, or a receipt log
  packnpub padlock replay <receipts> [options] -- <command>    Re-run a signed run and compare the outcome
  packnpub padlock replay <receipts> [options] --url <url>

Inspect options
  --probe                Call each tool marked readOnlyHint with a schema-valid input and with
                         inputs the schema forbids, then check errors and output shape
  --allow-write          Also call tools not marked readOnlyHint (only against a sandbox you own)
  --snapshot <file>      Compare tools/list with this snapshot; if the file is missing, save a baseline
  --update-snapshot      Overwrite --snapshot with this run's tools/list after comparing
  --out <file>           Write the JSON report to a file
  --sign <key.pem>       Sign this run with an Ed25519 private key (from keygen); needs --receipts
  --receipts <log>       Append the signed receipt to this JSON Lines log, chained to the one before it
                         (holds <log>.lock while writing; remove a lock an interrupted run left behind)
  --header "Name: value" Extra HTTP header (repeatable); values never appear in the report
  --timeout <ms>         Per-request timeout (default 10000)
  --json                 Print the JSON report instead of text

Verify options
  --trusted-key <v>      A public key PEM file, or a key id printed by keygen (repeatable). Every
                         receipt must be signed by one of these keys. Without it, verify checks that
                         nothing was changed and says which key signed, but not whose key that is.

Replay options
  --seq <n>              Which receipt in the log to replay (default: the newest)
  --trusted-key <v>      Refuse to replay unless every receipt was signed by one of these keys
  --allow-write          Needed again if the receipt's run used it
  --header, --timeout    As for inspect (the receipt's timeout is used by default)
  --json                 Print the comparison as JSON
  Replay never starts a command or contacts a URL taken from the receipt: you give the target again.

Exit codes: inspect 0 green, 2 amber (drift or warnings), 1 red (a contract was broken or the server
could not be inspected). verify 0 valid, 1 not. replay 0 same outcome, 2 different, 1 any error.

A green padlock means the tools matched their declared schemas for the listed checks at the stated
time. It is not a security review and does not mean a server is safe. A signature shows which key
signed a run; it does not say whose key that is unless you check it with --trusted-key.

Only inspect servers you run or have permission to test.`;

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

type TargetValues = {
  url?: string;
  header?: string[];
  timeout?: string;
};

/** The target from --url/--header or the command after "--". Returns an error message on bad input. */
function parseTarget(values: TargetValues, serverCommand: string[], cwd: string): Target | string {
  if (Boolean(values.url) === serverCommand.length > 0) {
    return "give exactly one target: --url <url>, or -- <command> [args...] for a stdio server";
  }
  if (values.url) {
    let u: URL;
    try {
      u = new URL(values.url);
    } catch {
      return `not a valid URL: ${values.url}`;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return "--url must be http(s)";
    const headers: Record<string, string> = {};
    for (const h of values.header ?? []) {
      const i = h.indexOf(":");
      if (i <= 0) return `--header must look like "Name: value"`;
      headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
    }
    return { transport: "http", url: values.url, headers };
  }
  if (values.header?.length) {
    return "--header only applies to --url targets; a stdio server takes its settings from its own command line or environment";
  }
  return { transport: "stdio", command: serverCommand[0], args: serverCommand.slice(1), cwd };
}

function parseTimeout(raw: string | undefined, fallback: number): number | string {
  const ms = raw === undefined ? fallback : Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : "--timeout must be a positive number of milliseconds";
}

function readTrustedKeys(values: string[] | undefined, cwd: string): string[] {
  return (values ?? []).map((v) => {
    const file = path.resolve(cwd, v);
    return trustedKeyId(!/^ed25519:/.test(v) && existsSync(file) ? readFileSync(file, "utf8") : v);
  });
}

async function runInspect(opts: Parameters<typeof inspect>[0]) {
  try {
    return await inspect(opts);
  } catch (err) {
    if (err instanceof TransportError || (err as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(`padlock: could not inspect the server: ${(err as Error).message}`);
      return undefined;
    }
    throw err;
  }
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Adds one receipt to a log. Holds <log>.lock while it re-reads the log, builds the receipt on the newest
 * one and replaces the file, so two runs that finish together cannot drop each other's receipt. The whole
 * log is rewritten as JSON Lines (exclusive temp file, then rename, keeping the log's mode), so a log that
 * was pretty-printed or lacks a final newline is normalised instead of corrupted. The new chain is checked
 * before it replaces the old one, so an append never turns a valid log into an invalid one.
 */
function appendReceipt(receiptsFile: string, build: (previous: Receipt | undefined) => Receipt): Receipt {
  mkdirSync(path.dirname(receiptsFile), { recursive: true });
  const lockFile = `${receiptsFile}.lock`;
  // The lock holds a token, so this run only ever removes a lock it took itself.
  const token = `${process.pid} ${randomBytes(16).toString("hex")}\n`;
  let fd: number | undefined;
  for (let attempt = 0; fd === undefined; attempt++) {
    try {
      fd = openSync(lockFile, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (attempt >= 100) {
        throw new ReceiptError(
          `${lockFile} exists: another padlock run is writing this log, so this run's receipt was not added. ` +
            "If no run is active, a run was interrupted: remove the .lock file and run again.",
        );
      }
      sleep(50);
    }
  }
  try {
    writeFileSync(fd, token);
  } catch (err) {
    // This run created the lock a moment ago and holds it open, so it is ours to remove even though it does
    // not hold the whole token yet; leaving it would block every later append.
    try {
      closeSync(fd);
    } catch {
      // the descriptor is gone either way
    }
    try {
      unlinkSync(lockFile);
    } catch {
      // already gone
    }
    throw err;
  }
  try {
    const log = readReceiptLog(receiptsFile);
    const receipt = build(log[log.length - 1]);
    const next = [...log, receipt];
    const check = verifyChain(next);
    if (!check.ok) {
      throw new ReceiptError(`the new receipt would not verify, so nothing was appended:\n  ${check.problems.join("\n  ")}`);
    }
    writeAtomic(receiptsFile, next.map((r) => `${JSON.stringify(r)}\n`).join(""));
    return receipt;
  } finally {
    releaseLock(fd, lockFile, token);
  }
}

/** The file a path names once symlinks are followed, as far as they can be for a file that does not exist yet. */
function realTarget(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    try {
      return path.join(realpathSync(path.dirname(file)), path.basename(file));
    } catch {
      return file;
    }
  }
}

/**
 * --out and --snapshot are written after the receipt is appended, so either one naming the receipt log or the
 * signing key would overwrite the signed history or the key. Refuse that before the run starts.
 */
function outputClash(cwd: string, values: { out?: string; snapshot?: string; receipts?: string; sign?: string }): string | undefined {
  const kept = [
    ["--receipts", values.receipts],
    ["--sign", values.sign],
  ] as const;
  const written = [
    ["--out", values.out],
    ["--snapshot", values.snapshot],
  ] as const;
  for (const [wFlag, w] of written) {
    if (!w) continue;
    for (const [kFlag, k] of kept) {
      if (k && realTarget(path.resolve(cwd, w)) === realTarget(path.resolve(cwd, k))) {
        return `${wFlag} and ${kFlag} name the same file; ${wFlag} would overwrite it. Choose another ${wFlag} path.`;
      }
    }
  }
  return undefined;
}

/** Never throws, so a failed release can neither hide the real error nor undo a receipt already written. */
function releaseLock(fd: number, lockFile: string, token: string) {
  try {
    closeSync(fd);
  } catch {
    // the descriptor is gone either way
  }
  try {
    if (readFileSync(lockFile, "utf8") === token) unlinkSync(lockFile);
  } catch {
    // already removed by hand, or not ours: leave it
  }
}

function keygen(values: { out?: string }, cwd: string): number {
  const prefix = path.resolve(cwd, values.out ?? "padlock-key");
  const privateFile = `${prefix}.pem`;
  const publicFile = `${prefix}.pub.pem`;
  for (const f of [privateFile, publicFile]) {
    if (existsSync(f)) {
      console.error(`${path.relative(cwd, f) || f} already exists; refusing to overwrite a key`);
      return 1;
    }
  }
  const { privatePem, publicPem, keyId } = generateSigningKey();
  try {
    mkdirSync(path.dirname(prefix), { recursive: true });
    writeFileSync(privateFile, privatePem, { mode: 0o600, flag: "wx" });
  } catch (err) {
    console.error(`could not write ${path.relative(cwd, privateFile) || privateFile}: ${(err as Error).message}`);
    return 1;
  }
  try {
    writeFileSync(publicFile, publicPem, { flag: "wx" });
  } catch (err) {
    // Leave no half key pair behind, or the next keygen refuses to overwrite it.
    try {
      unlinkSync(privateFile);
    } catch {
      // reported below with the original error
    }
    console.error(`could not write ${path.relative(cwd, publicFile) || publicFile}: ${(err as Error).message}`);
    return 1;
  }
  console.log(
    [
      `key id      ${keyId}`,
      `private key ${path.relative(cwd, privateFile)}  (keep it secret and out of git)`,
      `public key  ${path.relative(cwd, publicFile)}  (share it, or the key id, so others can check your receipts)`,
    ].join("\n"),
  );
  return 0;
}

function verifyFile(file: string, trusted: string[], cwd: string): number {
  let items: unknown[];
  try {
    items = parseReceipts(readFileSync(path.resolve(cwd, file), "utf8"));
  } catch (err) {
    console.error(`could not read ${file}: ${(err as Error).message}`);
    return 1;
  }
  const first = items[0] as { format?: unknown } | undefined;
  if (items.length === 1 && first?.format === REPORT_FORMAT) {
    if (trusted.length > 0) {
      console.error("a plain report is not signed, so --trusted-key cannot be checked; sign runs with --sign and --receipts");
      return 1;
    }
    const report = first as PadlockReport;
    const ok = verifyReportHash(report);
    console.log(ok ? `report sha256 OK (${report.reportSha256})` : "report sha256 MISMATCH: the report was changed after it was written");
    if (ok) console.log("note: a report's sha256 only shows it was not changed when compared with a digest you got separately; it does not show who ran the check (use signed receipts for that)");
    return ok ? 0 : 1;
  }
  const v = verifyChain(items, trusted);
  if (!v.ok) {
    console.log(`receipts INVALID (${v.count} checked):\n  ${v.problems.join("\n  ")}`);
    return 1;
  }
  const last = items[items.length - 1] as Receipt;
  console.log(
    [
      `receipts OK: ${v.count} receipt(s), chain intact, signatures valid`,
      `signed by   ${v.keyIds.join(", ")}${trusted.length > 0 ? " (trusted)" : " (not checked against a trusted key: pass --trusted-key)"}`,
      `newest      receipt ${last.seq}, ${last.report.padlock.toUpperCase()}, checked ${last.report.checkedAt}`,
      "note: a chain shows no receipt was changed, removed from the middle or reordered; it cannot show newer receipts were cut off the end",
    ].join("\n"),
  );
  return 0;
}

async function replay(
  file: string,
  values: TargetValues & { seq?: string; "allow-write"?: boolean; json?: boolean; "trusted-key"?: string[] },
  serverCommand: string[],
  cwd: string,
  clientVersion: string,
): Promise<number> {
  let trusted: string[];
  try {
    trusted = readTrustedKeys(values["trusted-key"], cwd);
  } catch (err) {
    console.error(`--trusted-key: ${(err as Error).message}`);
    return 1;
  }
  let items: unknown[];
  try {
    items = parseReceipts(readFileSync(path.resolve(cwd, file), "utf8"));
  } catch (err) {
    console.error(`could not read ${file}: ${(err as Error).message}`);
    return 1;
  }
  const chain = verifyChain(items, trusted);
  if (!chain.ok) {
    console.error(`refusing to replay: the receipts do not verify\n  ${chain.problems.join("\n  ")}`);
    return 1;
  }
  const receipts = items as Receipt[];
  const seq = values.seq === undefined ? receipts[receipts.length - 1].seq : Number(values.seq);
  const receipt = receipts.find((r) => r.seq === seq);
  if (!receipt) {
    console.error(`no receipt with seq ${values.seq} in ${file}`);
    return 1;
  }
  if (receipt.run.allowWrite && !values["allow-write"]) {
    console.error("this receipt's run called tools not marked readOnlyHint; pass --allow-write again to replay it (only against a sandbox you own)");
    return 1;
  }
  const target = parseTarget(values, serverCommand, cwd);
  if (typeof target === "string") {
    console.error(`${target}\nreplay needs the target again; it never runs a command or contacts a URL taken from the receipt`);
    return 1;
  }
  const timeoutMs = parseTimeout(values.timeout, receipt.run.timeoutMs);
  if (typeof timeoutMs === "string") {
    console.error(timeoutMs);
    return 1;
  }

  const result = await runInspect({
    target,
    previous: receipt.snapshot,
    probe: receipt.run.probe,
    allowWrite: receipt.run.allowWrite,
    timeoutMs,
    clientVersion,
  });
  if (!result) return 1;
  const { report } = result;
  const sameTarget = canonicalJson(describeTarget(target)) === canonicalJson(receipt.report.target);
  const outcomeDiffs = compareOutcomes(receipt.report.checks, report.checks);
  const drift = report.checks.filter((c) => c.kind === "drift");
  const same = outcomeDiffs.length === 0 && drift.length === 0;
  if (values.json) {
    console.log(
      JSON.stringify(
        {
          receipt: { seq: receipt.seq, receiptSha256: receipt.receiptSha256, signedBy: receipt.signer.keyId, checkedAt: receipt.report.checkedAt },
          replayedAt: report.checkedAt,
          same,
          sameTarget,
          surfaceChanges: drift.map((c) => ({ tool: c.tool, detail: c.detail })),
          outcomeChanges: outcomeDiffs,
          padlock: { before: receipt.report.padlock, after: report.padlock },
        },
        null,
        2,
      ),
    );
  } else {
    const lines = [
      `packnpub padlock replay: ${same ? "SAME" : "DIFFERENT"}  receipt ${receipt.seq} (${receipt.report.checkedAt}, signed by ${receipt.signer.keyId})`,
      `  padlock then ${receipt.report.padlock.toUpperCase()}, now ${report.padlock.toUpperCase()}`,
    ];
    if (!sameTarget) lines.push("  note: the target you gave is not described the same way as the receipt's target");
    for (const c of drift) lines.push(`  surface ${c.tool ?? ""}: ${c.detail.replace("previous snapshot", "receipt")}`);
    for (const d of outcomeDiffs) {
      lines.push(`  outcome ${d.kind} ${d.tool ?? ""}${d.input === undefined ? "" : ` ${canonicalJson(d.input)}`}: ${d.before ?? "(absent)"} -> ${d.after ?? "(absent)"}`);
    }
    console.log(lines.join("\n"));
  }
  return same ? 0 : 2;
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
        sign: { type: "string" },
        receipts: { type: "string" },
        "trusted-key": { type: "string", multiple: true },
        seq: { type: "string" },
        url: { type: "string" },
        header: { type: "string", multiple: true },
        timeout: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (err) {
    console.error((err as Error).message);
    // replay keeps 2 for "a different outcome", so its usage errors are 1
    // verify and replay document their own exit codes, in which every error is 1
    return own[0] === "replay" || own[0] === "verify" ? 1 : 2;
  }

  const sub = positionals[0] ?? "";
  if (values.help || sub === "" || sub === "help") {
    console.log(PADLOCK_HELP);
    return 0;
  }

  if (sub === "keygen") return keygen(values, cwd);

  if (sub === "verify") {
    const file = positionals[1];
    if (!file) {
      console.error("usage: packnpub padlock verify <report.json|receipts.jsonl> [--trusted-key <pub.pem|id>]");
      return 1;
    }
    let trusted: string[];
    try {
      trusted = readTrustedKeys(values["trusted-key"], cwd);
    } catch (err) {
      console.error(`--trusted-key: ${(err as Error).message}`);
      return 1;
    }
    return verifyFile(file, trusted, cwd);
  }

  if (sub === "replay") {
    const file = positionals[1];
    if (!file) {
      console.error("usage: packnpub padlock replay <receipts.jsonl> [--seq n] -- <command> [args...]  (or --url <url>)");
      // replay keeps 2 for "a different outcome", so a usage error is 1
      return 1;
    }
    return replay(file, values, serverCommand, cwd, clientVersion);
  }

  if (sub !== "inspect") {
    console.error(`unknown padlock command: ${sub}\n\n${PADLOCK_HELP}`);
    return 2;
  }

  const target = parseTarget(values, serverCommand, cwd);
  if (typeof target === "string") {
    console.error(target);
    return 2;
  }
  const timeoutMs = parseTimeout(values.timeout, 10_000);
  if (typeof timeoutMs === "string") {
    console.error(timeoutMs);
    return 2;
  }

  if (Boolean(values.sign) !== Boolean(values.receipts)) {
    console.error("--sign and --receipts go together: --sign <key.pem> --receipts <log.jsonl>");
    return 2;
  }
  const receiptsFile = values.receipts ? path.resolve(cwd, values.receipts) : undefined;
  const clash = outputClash(cwd, values);
  if (clash) {
    console.error(clash);
    return 2;
  }
  let privateKey;
  if (values.sign && receiptsFile) {
    try {
      privateKey = loadPrivateKey(readFileSync(path.resolve(cwd, values.sign), "utf8"));
    } catch (err) {
      const msg = err instanceof ReceiptError ? err.message : `could not read ${values.sign}: ${(err as Error).message}`;
      console.error(`padlock: ${msg}`);
      return 1;
    }
    try {
      readReceiptLog(receiptsFile); // refuse a broken log before spending a run on it
    } catch (err) {
      const msg = err instanceof ReceiptError ? err.message : `could not read ${values.receipts}: ${(err as Error).message}`;
      console.error(`padlock: ${msg}`);
      return 1;
    }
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

  const run = { probe: Boolean(values.probe), allowWrite: Boolean(values["allow-write"]), timeoutMs };
  const result = await runInspect({ target, previous, ...run, clientVersion });
  if (!result) return 1;
  const { report, snapshot } = result;

  // Commit the receipt before the snapshot moves on, so a run that could not be recorded never becomes
  // the baseline for the next one.
  let receiptLine: string | undefined;
  if (privateKey && receiptsFile) {
    let receipt: Receipt;
    try {
      receipt = appendReceipt(receiptsFile, (prev) => createReceipt({ report, snapshot, run, privateKey, previous: prev }));
    } catch (err) {
      console.error(`padlock: ${(err as Error).message}`);
      return 1;
    }
    receiptLine = `  receipt ${receipt.seq} signed by ${receipt.signer.keyId}, appended to ${path.relative(cwd, receiptsFile) || receiptsFile}`;
  }
  if (snapshotFile && (!previous || values["update-snapshot"])) writeJson(snapshotFile, snapshot);
  if (values.out) writeJson(path.resolve(cwd, values.out), report);
  console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
  if (receiptLine && !values.json) console.log(receiptLine);
  if (report.padlock === "red") return 1;
  if (report.padlock === "amber") return 2;
  return 0;
}
