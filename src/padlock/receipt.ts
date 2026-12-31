import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signBytes,
  verify as verifyBytes,
  type KeyObject,
} from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { REPORT_FORMAT, SNAPSHOT_FORMAT, verifyReportHash, type PadlockCheck, type PadlockReport, type Snapshot } from "./inspect.js";
import { canonicalJson } from "./schema.js";

export const RECEIPT_FORMAT = "packnpub-padlock-receipt/1";
export const RECEIPT_ALG = "Ed25519";

/** The options a run used, so a replay can repeat it. */
export interface ReceiptRun {
  probe: boolean;
  allowWrite: boolean;
  timeoutMs: number;
}

export interface ReceiptSigner {
  alg: typeof RECEIPT_ALG;
  /** "ed25519:" plus the first 32 hex characters of the SHA-256 of the raw public key. */
  keyId: string;
  /** Raw 32-byte Ed25519 public key, base64url. */
  publicKey: string;
}

/**
 * One signed run. receiptSha256 covers every field except itself and signature; the signature covers
 * receiptSha256. prevReceiptSha256 chains each receipt to the one before it in the same log.
 */
export interface Receipt {
  format: typeof RECEIPT_FORMAT;
  seq: number;
  prevReceiptSha256: string | null;
  issuedAt: string;
  run: ReceiptRun;
  report: PadlockReport;
  snapshot: Snapshot;
  signer: ReceiptSigner;
  receiptSha256: string;
  signature: string;
}

export class ReceiptError extends Error {}

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const CHECK_KINDS = ["surface", "drift", "probe-valid", "probe-invalid", "output"];
const CHECK_STATUSES = ["pass", "fail", "warn", "skip"];
const isCheck = (c: unknown): boolean =>
  isObject(c) &&
  CHECK_KINDS.includes(c.kind as string) &&
  CHECK_STATUSES.includes(c.status as string) &&
  typeof c.detail === "string" &&
  (c.tool === undefined || typeof c.tool === "string");

function rawPublicKey(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") throw new ReceiptError("key is not an Ed25519 key");
  return Buffer.from(jwk.x, "base64url");
}

function publicKeyFromRaw(raw: string): KeyObject {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 32) throw new ReceiptError("signer.publicKey is not a 32-byte Ed25519 key");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: bytes.toString("base64url") }, format: "jwk" });
}

export function keyIdFor(key: KeyObject): string {
  return `ed25519:${createHash("sha256").update(rawPublicKey(key)).digest("hex").slice(0, 32)}`;
}

/** A new Ed25519 key pair as PEM text. Keep the private key out of git. */
export function generateSigningKey(): { privatePem: string; publicPem: string; keyId: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    keyId: keyIdFor(publicKey),
  };
}

export function loadPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (err) {
    throw new ReceiptError(`not a PEM private key: ${(err as Error).message}`);
  }
  if (key.asymmetricKeyType !== "ed25519") throw new ReceiptError(`signing key must be Ed25519, got ${key.asymmetricKeyType ?? "unknown"}`);
  return key;
}

/** A key id from a trusted public key: a PEM public key, or an "ed25519:..." key id as printed by keygen. */
export function trustedKeyId(value: string): string {
  const trimmed = value.trim();
  if (/^ed25519:[0-9a-f]{32}$/.test(trimmed)) return trimmed;
  let key: KeyObject;
  try {
    key = createPublicKey(trimmed);
  } catch (err) {
    throw new ReceiptError(`not a PEM public key or an ed25519:<id> key id: ${(err as Error).message}`);
  }
  if (key.asymmetricKeyType !== "ed25519") throw new ReceiptError("trusted key must be Ed25519");
  return keyIdFor(key);
}

const signingInput = (receiptSha256: string) => Buffer.from(`${RECEIPT_FORMAT}\n${receiptSha256}`, "utf8");

export function hashReceipt(receipt: Omit<Receipt, "receiptSha256" | "signature"> | Receipt): string {
  const { receiptSha256: _h, signature: _s, ...body } = receipt as Receipt;
  return sha(canonicalJson(body));
}

export interface CreateReceiptOptions {
  report: PadlockReport;
  snapshot: Snapshot;
  run: ReceiptRun;
  privateKey: KeyObject;
  /** The last receipt in the log this one is appended to. */
  previous?: Receipt;
  now?: () => Date;
}

export function createReceipt(opts: CreateReceiptOptions): Receipt {
  const publicKey = createPublicKey(opts.privateKey);
  const body: Omit<Receipt, "receiptSha256" | "signature"> = JSON.parse(
    JSON.stringify({
      format: RECEIPT_FORMAT,
      seq: opts.previous ? opts.previous.seq + 1 : 1,
      prevReceiptSha256: opts.previous ? opts.previous.receiptSha256 : null,
      issuedAt: (opts.now ?? (() => new Date()))().toISOString(),
      run: { probe: opts.run.probe, allowWrite: opts.run.allowWrite, timeoutMs: opts.run.timeoutMs },
      report: opts.report,
      snapshot: opts.snapshot,
      signer: { alg: RECEIPT_ALG, keyId: keyIdFor(publicKey), publicKey: rawPublicKey(publicKey).toString("base64url") },
    }),
  );
  const receiptSha256 = hashReceipt(body);
  const signature = signBytes(null, signingInput(receiptSha256), opts.privateKey).toString("base64url");
  return { ...body, receiptSha256, signature };
}

export interface ReceiptVerification {
  ok: boolean;
  keyId?: string;
  problems: string[];
}

/** Checks one receipt on its own: hashes, signature, and (with trustedKeyIds) who signed it. */
export function verifyReceipt(receipt: unknown, trustedKeyIds?: string[]): ReceiptVerification {
  try {
    return checkReceipt(receipt, trustedKeyIds);
  } catch (err) {
    // An untrusted receipt can be shaped to break hashing (for example nesting deep enough to overflow
    // the stack); that makes it invalid, not a crash.
    return { ok: false, problems: [`the receipt could not be checked: ${(err as Error).message}`] };
  }
}

function checkReceipt(receipt: unknown, trustedKeyIds?: string[]): ReceiptVerification {
  const problems: string[] = [];
  if (!isObject(receipt) || receipt.format !== RECEIPT_FORMAT) {
    return { ok: false, problems: [`not a ${RECEIPT_FORMAT} receipt`] };
  }
  const r = receipt as unknown as Receipt;
  if (!Number.isInteger(r.seq) || r.seq < 1) problems.push("seq is not a positive integer");
  if (typeof r.issuedAt !== "string") problems.push("issuedAt is not a string");
  if (!isObject(r.report) || !verifyReportHash(r.report)) problems.push("the report inside was changed after it was written (reportSha256 mismatch)");
  if (
    isObject(r.report) &&
    (r.report.format !== REPORT_FORMAT ||
      !["green", "amber", "red"].includes(r.report.padlock as string) ||
      !Array.isArray(r.report.checks) ||
      !r.report.checks.every(isCheck) ||
      typeof r.report.checkedAt !== "string")
  ) {
    problems.push("the report inside is not a padlock report (format, padlock, checks or checkedAt missing or malformed)");
  }
  if (!isObject(r.snapshot) || r.snapshot.format !== SNAPSHOT_FORMAT || !Array.isArray(r.snapshot.tools) || !r.snapshot.tools.every((t) => isObject(t) && typeof t.name === "string")) {
    problems.push(`snapshot is missing or not ${SNAPSHOT_FORMAT}`);
  } else {
    const toolsSha = sha(canonicalJson(r.snapshot.tools));
    if (toolsSha !== r.snapshot.sha256) problems.push("the snapshot's tools do not match its sha256");
    // A report with no snapshot reference cannot show it was made from this snapshot, so that fails too.
    if (isObject(r.report) && (!isObject(r.report.snapshot) || r.report.snapshot.sha256 !== r.snapshot.sha256)) {
      problems.push("the snapshot is not the one the report was made from");
    }
  }
  if (!isObject(r.run) || (isObject(r.report) && r.report.probed !== r.run.probe)) problems.push("run options do not match the report");
  if (typeof r.receiptSha256 !== "string" || r.receiptSha256 !== hashReceipt(r)) {
    problems.push("the receipt was changed after it was signed (receiptSha256 mismatch)");
  }

  let keyId: string | undefined;
  if (!isObject(r.signer) || r.signer.alg !== RECEIPT_ALG || typeof r.signer.publicKey !== "string") {
    problems.push("signer is missing or not Ed25519");
  } else {
    try {
      const pub = publicKeyFromRaw(r.signer.publicKey);
      keyId = keyIdFor(pub);
      if (r.signer.keyId !== keyId) problems.push("signer.keyId does not match signer.publicKey");
      const sigOk =
        typeof r.signature === "string" &&
        typeof r.receiptSha256 === "string" &&
        verifyBytes(null, signingInput(r.receiptSha256), pub, Buffer.from(r.signature, "base64url"));
      if (!sigOk) problems.push("signature does not verify");
    } catch (err) {
      problems.push(`signer key is unusable: ${(err as Error).message}`);
    }
  }
  if (trustedKeyIds && trustedKeyIds.length > 0 && keyId && !trustedKeyIds.includes(keyId)) {
    problems.push(`signed by ${keyId}, which is not a trusted key`);
  }
  return { ok: problems.length === 0, keyId, problems };
}

export interface ChainVerification {
  ok: boolean;
  count: number;
  keyIds: string[];
  /** Each problem names the receipt by seq, or by line when seq is unreadable. */
  problems: string[];
}

/**
 * Checks every receipt and the links between them. A chain proves no receipt was changed, removed from
 * the middle or reordered; it cannot show that the newest receipts were cut off the end.
 */
export function verifyChain(receipts: unknown[], trustedKeyIds?: string[]): ChainVerification {
  const problems: string[] = [];
  const keyIds = new Set<string>();
  let prev: Receipt | undefined;
  receipts.forEach((raw, i) => {
    const v = verifyReceipt(raw, trustedKeyIds);
    const r = raw as Receipt;
    const label = isObject(raw) && Number.isInteger(r.seq) ? `receipt ${r.seq}` : `line ${i + 1}`;
    for (const p of v.problems) problems.push(`${label}: ${p}`);
    if (v.keyId) keyIds.add(v.keyId);
    if (isObject(raw)) {
      const expectedSeq = i + 1;
      if (r.seq !== expectedSeq) problems.push(`${label}: expected seq ${expectedSeq} (a receipt is missing, added or out of order)`);
      const expectedPrev = prev ? prev.receiptSha256 : null;
      if (r.prevReceiptSha256 !== expectedPrev) problems.push(`${label}: prevReceiptSha256 does not link to the receipt before it`);
      // issuedAt is set while the log is locked, so it follows append order; checkedAt does not, because a run
      // can finish its check, wait for the lock, and be appended after a run that finished later.
      if (prev && typeof r.issuedAt === "string" && typeof prev.issuedAt === "string" && r.issuedAt < prev.issuedAt) {
        problems.push(`${label}: issuedAt is earlier than the receipt before it`);
      }
    }
    prev = isObject(raw) ? r : undefined;
  });
  if (receipts.length === 0) problems.push("no receipts found");
  return { ok: problems.length === 0, count: receipts.length, keyIds: [...keyIds].sort(), problems };
}

/** A receipt log is JSON Lines, one receipt per line. A single pretty-printed receipt also parses. */
export function parseReceipts(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  try {
    const whole = JSON.parse(trimmed);
    if (Array.isArray(whole)) return whole;
    return [whole];
  } catch {
    /* not one JSON value: read as JSON Lines */
  }
  const out: unknown[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() === "") return;
    try {
      out.push(JSON.parse(line));
    } catch {
      throw new ReceiptError(`line ${i + 1} is not valid JSON`);
    }
  });
  return out;
}

/** Reads a receipt log; a missing file is an empty log. Refuses to return a broken chain. */
export function readReceiptLog(file: string): Receipt[] {
  if (!existsSync(file)) return [];
  const receipts = parseReceipts(readFileSync(file, "utf8"));
  const v = verifyChain(receipts);
  if (!v.ok && receipts.length > 0) throw new ReceiptError(`existing receipt log does not verify, so nothing was appended:\n  ${v.problems.join("\n  ")}`);
  return receipts as Receipt[];
}

export interface ReplayDifference {
  kind: PadlockCheck["kind"];
  tool?: string;
  input?: unknown;
  before?: PadlockCheck["status"];
  after?: PadlockCheck["status"];
}

// Keeps a check with no input apart from one whose input is null (JSON drops undefined, keeps null).
const outcomeKey = (c: PadlockCheck) => canonicalJson([c.kind, c.tool ?? null, c.input !== undefined, c.input ?? null]);

/**
 * Compares the outcomes of a replay with the receipt's run: same check, same tool, same input, same status.
 * Drift checks are left out, because the original run's drift was measured against a snapshot the receipt
 * does not carry; replay measures drift against the receipt's own snapshot instead.
 */
export function compareOutcomes(before: PadlockCheck[], after: PadlockCheck[]): ReplayDifference[] {
  const group = (checks: PadlockCheck[]) => {
    const m = new Map<string, PadlockCheck[]>();
    for (const c of checks) {
      if (c.kind === "drift") continue;
      const k = outcomeKey(c);
      m.set(k, [...(m.get(k) ?? []), c]);
    }
    return m;
  };
  const a = group(before);
  const b = group(after);
  const diffs: ReplayDifference[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const xs = (a.get(k) ?? []).map((c) => c.status).sort();
    const ys = (b.get(k) ?? []).map((c) => c.status).sort();
    const sample = (a.get(k) ?? b.get(k) ?? [])[0];
    const n = Math.max(xs.length, ys.length);
    for (let i = 0; i < n; i++) {
      if (xs[i] === ys[i]) continue;
      diffs.push({ kind: sample.kind, tool: sample.tool, input: sample.input, before: xs[i], after: ys[i] });
    }
  }
  return diffs;
}
