import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.js";
import { hashReport, inspect, type PadlockReport, type Snapshot } from "../src/padlock/inspect.js";
import {
  compareOutcomes,
  createReceipt,
  generateSigningKey,
  hashReceipt,
  keyIdFor,
  loadPrivateKey,
  parseReceipts,
  ReceiptError,
  trustedKeyId,
  verifyChain,
  verifyReceipt,
  type Receipt,
} from "../src/padlock/receipt.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-mcp-server.mjs");
const RUN = { probe: true, allowWrite: false, timeoutMs: 10_000 };

let base: { report: PadlockReport; snapshot: Snapshot };
beforeAll(async () => {
  base = await inspect({ target: { transport: "stdio", command: process.execPath, args: [FIXTURE] }, probe: true, clientVersion: "test" });
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "packnpub-receipt-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

// Test keys only, made fresh for each run. No real secret is used anywhere in these tests.
const testKey = () => {
  const k = generateSigningKey();
  return { ...k, privateKey: loadPrivateKey(k.privatePem) };
};

function chainOf(n: number, key = testKey()): Receipt[] {
  const out: Receipt[] = [];
  for (let i = 0; i < n; i++) {
    out.push(createReceipt({ ...base, run: RUN, privateKey: key.privateKey, previous: out[i - 1], now: () => new Date(Date.UTC(2026, 11, 19, 12, i)) }));
  }
  return out;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe("padlock receipts", () => {
  it("signs a run and verifies it, naming the key that signed", () => {
    const key = testKey();
    const r = createReceipt({ ...base, run: RUN, privateKey: key.privateKey });
    expect(r.seq).toBe(1);
    expect(r.prevReceiptSha256).toBeNull();
    expect(r.signer.keyId).toBe(key.keyId);
    expect(r.receiptSha256).toBe(hashReceipt(r));
    expect(verifyReceipt(r)).toEqual({ ok: true, keyId: key.keyId, problems: [] });
    expect(verifyReceipt(clone(r), [key.keyId]).ok).toBe(true);
  });

  it("rejects a receipt whose report, run or date was changed", () => {
    const r = createReceipt({ ...base, run: RUN, privateKey: testKey().privateKey });

    const report = clone(r);
    report.report.padlock = "green";
    report.report.checkedAt = "2000-01-01T00:00:00.000Z";
    expect(verifyReceipt(report).problems.join()).toMatch(/reportSha256 mismatch/);

    const rehashed = clone(r);
    rehashed.report.checkedAt = "2000-01-01T00:00:00.000Z";
    rehashed.report.reportSha256 = hashReport(rehashed.report);
    expect(verifyReceipt(rehashed).problems.join()).toMatch(/receiptSha256 mismatch/);

    const resigned = clone(r);
    resigned.issuedAt = "2000-01-01T00:00:00.000Z";
    resigned.receiptSha256 = hashReceipt(resigned);
    expect(verifyReceipt(resigned).problems.join()).toMatch(/signature does not verify/);

    const runChanged = clone(r);
    runChanged.run.probe = false;
    expect(verifyReceipt(runChanged).ok).toBe(false);
  });

  it("rejects a snapshot that does not match the report", () => {
    const r = createReceipt({ ...base, run: RUN, privateKey: testKey().privateKey });
    const s = clone(r);
    s.snapshot.tools.pop();
    expect(verifyReceipt(s).problems.join()).toMatch(/snapshot's tools do not match/);
  });

  it("rejects a validly signed receipt whose report is not a padlock report", () => {
    const key = testKey();
    const odd = clone(base.report) as unknown as Record<string, unknown>;
    odd.padlock = 7;
    odd.checks = "none";
    odd.reportSha256 = hashReport(odd as unknown as PadlockReport);
    const r = createReceipt({ report: odd as unknown as PadlockReport, snapshot: base.snapshot, run: RUN, privateKey: key.privateKey });
    expect(verifyReceipt(r).problems.join()).toMatch(/not a padlock report/);
  });

  it("rejects a signed receipt with a non-padlock format, a malformed check or a malformed snapshot tool", () => {
    const key = testKey();
    const signedWith = (edit: (report: Record<string, unknown>, snapshot: Record<string, unknown>) => void) => {
      const report = clone(base.report) as unknown as Record<string, unknown>;
      const snapshot = clone(base.snapshot) as unknown as Record<string, unknown>;
      edit(report, snapshot);
      report.reportSha256 = hashReport(report as unknown as PadlockReport);
      return createReceipt({ report: report as unknown as PadlockReport, snapshot: snapshot as unknown as Snapshot, run: RUN, privateKey: key.privateKey });
    };
    expect(verifyReceipt(signedWith((r) => (r.format = "something-else/1"))).problems.join()).toMatch(/not a padlock report/);
    expect(verifyReceipt(signedWith((r) => (r.checks as unknown[]).push(null))).problems.join()).toMatch(/not a padlock report/);
    expect(verifyReceipt(signedWith((r) => (r.checks as unknown[]).push({ kind: "output", status: "maybe", detail: "x" }))).ok).toBe(false);
    const badTool = signedWith((_r, s) => (s.tools as unknown[]).push(null));
    expect(verifyReceipt(badTool).problems.join()).toMatch(/snapshot is missing or not/);
    expect(verifyReceipt(signedWith((r) => delete r.snapshot)).problems.join()).toMatch(/not the one the report was made from/);
    // A chain holding such a receipt is refused, so replay never reaches compareOutcomes or diffSnapshots with it.
    expect(verifyChain([badTool]).ok).toBe(false);
  });

  it("reports a receipt nested deep enough to break hashing as invalid instead of crashing", () => {
    const r = clone(createReceipt({ ...base, run: RUN, privateKey: testKey().privateKey })) as unknown as Record<string, unknown>;
    let deep: unknown = 0;
    for (let i = 0; i < 200_000; i++) deep = [deep];
    (r.snapshot as Record<string, unknown>).tools = [{ name: "x", inputSchema: deep }];
    const v = verifyReceipt(r);
    expect(v.ok).toBe(false);
    expect(v.problems.join()).toMatch(/could not be checked/);
    expect(verifyChain([r]).ok).toBe(false);
  });

  it("covers a __proto__ key in the receipt hash, so it cannot be added or changed after signing", () => {
    const r = createReceipt({ ...base, run: RUN, privateKey: testKey().privateKey });
    const line = JSON.stringify(r);
    // JSON.parse makes "__proto__" an ordinary own property; it must count towards receiptSha256.
    const added = JSON.parse(`${line.slice(0, -1)},"__proto__":{"extra":"not signed"}}`);
    expect(Object.keys(added)).toContain("__proto__");
    expect(verifyReceipt(added).problems.join()).toMatch(/receiptSha256 mismatch/);
  });

  it("only trusts the keys it is told to: a re-signed receipt verifies but names a different key", () => {
    const owner = testKey();
    const forger = testKey();
    const original = createReceipt({ ...base, run: RUN, privateKey: owner.privateKey });
    const body = clone(original);
    body.report.padlock = "green";
    body.report.reportSha256 = hashReport(body.report);
    const forged = createReceipt({ report: body.report, snapshot: body.snapshot, run: RUN, privateKey: forger.privateKey });
    expect(verifyReceipt(forged).ok).toBe(true);
    expect(verifyReceipt(forged).keyId).toBe(forger.keyId);
    expect(verifyReceipt(forged, [owner.keyId]).problems.join()).toMatch(/not a trusted key/);
  });

  it("catches a swapped public key", () => {
    const r = createReceipt({ ...base, run: RUN, privateKey: testKey().privateKey });
    const other = testKey();
    const swapped = clone(r);
    swapped.signer.publicKey = createReceipt({ ...base, run: RUN, privateKey: other.privateKey }).signer.publicKey;
    const problems = verifyReceipt(swapped).problems.join();
    expect(problems).toMatch(/keyId does not match/);
    expect(problems).toMatch(/signature does not verify/);
  });

  it("accepts trusted keys as PEM or key id and refuses other key types", () => {
    const k = testKey();
    expect(trustedKeyId(k.publicPem)).toBe(k.keyId);
    expect(trustedKeyId(k.keyId)).toBe(k.keyId);
    expect(keyIdFor(k.privateKey)).toBe(k.keyId);
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect(() => trustedKeyId(rsa.publicKey.export({ format: "pem", type: "spki" }).toString())).toThrow(ReceiptError);
    expect(() => loadPrivateKey(rsa.privateKey.export({ format: "pem", type: "pkcs8" }).toString())).toThrow(/must be Ed25519/);
    expect(() => trustedKeyId("not a key")).toThrow(ReceiptError);
  });

  it("verifies a chain and catches a removed, reordered or forged link", () => {
    const chain = chainOf(3);
    expect(chain.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(chain[1].prevReceiptSha256).toBe(chain[0].receiptSha256);
    expect(verifyChain(chain)).toMatchObject({ ok: true, count: 3 });

    expect(verifyChain([chain[0], chain[2]]).problems.join()).toMatch(/expected seq 2/);
    expect(verifyChain([chain[1], chain[0], chain[2]]).ok).toBe(false);
    expect(verifyChain([chain[0], chainOf(2)[1], chain[2]]).problems.join()).toMatch(/does not link/);
    expect(verifyChain([]).ok).toBe(false);
  });

  it("orders a chain by when each receipt was appended, not when its check ran", () => {
    const key = testKey();
    // The second run finished its check first, then waited for the lock while the first run was appended.
    const late = clone(base.report);
    late.checkedAt = "2026-12-19T12:05:00.000Z";
    late.reportSha256 = hashReport(late);
    const early = clone(base.report);
    early.checkedAt = "2026-12-19T12:01:00.000Z";
    early.reportSha256 = hashReport(early);
    const first = createReceipt({ report: late, snapshot: base.snapshot, run: RUN, privateKey: key.privateKey, now: () => new Date(Date.UTC(2026, 11, 19, 12, 6)) });
    const second = createReceipt({ report: early, snapshot: base.snapshot, run: RUN, privateKey: key.privateKey, previous: first, now: () => new Date(Date.UTC(2026, 11, 19, 12, 7)) });
    expect(verifyChain([first, second])).toMatchObject({ ok: true, count: 2 });

    const backwards = createReceipt({ ...base, run: RUN, privateKey: key.privateKey, previous: first, now: () => new Date(Date.UTC(2026, 11, 19, 12, 0)) });
    expect(verifyChain([first, backwards]).problems.join()).toMatch(/issuedAt is earlier than the receipt before it/);
  });

  it("reports malformed timestamps in a chain instead of throwing", () => {
    const weird = [{ report: { checkedAt: "x" }, issuedAt: "x" }, { report: { checkedAt: { toString: null } }, issuedAt: { toString: null } }];
    expect(() => verifyChain(weird)).not.toThrow();
    expect(verifyChain(weird).ok).toBe(false);
    const noDate = clone(chainOf(1)[0]) as unknown as Record<string, unknown>;
    delete noDate.issuedAt;
    expect(verifyReceipt(noDate).problems.join()).toMatch(/issuedAt is not a string/);
  });

  it("cannot tell that the newest receipts were cut off the end (documented limit)", () => {
    const chain = chainOf(3);
    expect(verifyChain(chain.slice(0, 2)).ok).toBe(true);
  });

  it("parses JSON Lines and single pretty-printed receipts", () => {
    const chain = chainOf(2);
    expect(parseReceipts(chain.map((r) => JSON.stringify(r)).join("\n") + "\n")).toHaveLength(2);
    expect(parseReceipts(JSON.stringify(chain[0], null, 2))).toHaveLength(1);
    expect(() => parseReceipts("{}\nnot json")).toThrow(/line 2/);
    expect(() => parseReceipts("\n{}\n\n{}\nnot json")).toThrow(/line 5/);
  });

  it("compares outcomes by check, tool, input and status, ignoring drift and wording", () => {
    const before = base.report.checks;
    expect(compareOutcomes(before, clone(before))).toEqual([]);
    const reworded = clone(before).map((c) => ({ ...c, detail: "different words" }));
    expect(compareOutcomes(before, reworded)).toEqual([]);
    const flipped = clone(before);
    const i = flipped.findIndex((c) => c.kind === "output" && c.tool === "echo");
    flipped[i].status = "fail";
    expect(compareOutcomes(before, flipped)).toEqual([{ kind: "output", tool: "echo", input: undefined, before: "pass", after: "fail" }]);
    expect(compareOutcomes(before, [...clone(before), { kind: "drift", tool: "echo", status: "warn", detail: "x" }])).toEqual([]);
  });

  it("keeps a check with no input apart from the same check with a null input", () => {
    const absent = { kind: "probe-valid" as const, tool: "echo", status: "pass" as const, detail: "x" };
    const nulled = { ...absent, input: null };
    expect(compareOutcomes([absent], [nulled])).toHaveLength(2);
    expect(compareOutcomes([absent], [{ ...absent, input: undefined }])).toEqual([]);
  });
});

describe("packnpub padlock keygen, signed inspect, verify and replay", () => {
  const quiet = () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    return { out: () => log.mock.calls.flat().join("\n"), err: () => err.mock.calls.flat().join("\n") };
  };
  const inspectSigned = (...extra: string[]) =>
    run(["padlock", "inspect", "--probe", "--sign", "key.pem", "--receipts", "receipts.jsonl", "--", process.execPath, FIXTURE, ...extra], dir);

  it("makes a key pair and refuses to overwrite it", async () => {
    const io = quiet();
    expect(await run(["padlock", "keygen", "--out", "keys/padlock"], dir)).toBe(0);
    expect(io.out()).toMatch(/key id\s+ed25519:[0-9a-f]{32}/);
    const priv = path.join(dir, "keys", "padlock.pem");
    expect(readFileSync(priv, "utf8")).toMatch(/BEGIN PRIVATE KEY/);
    expect(readFileSync(path.join(dir, "keys", "padlock.pub.pem"), "utf8")).toMatch(/BEGIN PUBLIC KEY/);
    if (process.platform !== "win32") expect(statSync(priv).mode & 0o077).toBe(0);
    const before = [readFileSync(priv, "utf8"), readFileSync(path.join(dir, "keys", "padlock.pub.pem"), "utf8")];
    expect(await run(["padlock", "keygen", "--out", "keys/padlock"], dir)).toBe(1);
    expect(io.err()).toMatch(/refusing to overwrite/);
    expect([readFileSync(priv, "utf8"), readFileSync(path.join(dir, "keys", "padlock.pub.pem"), "utf8")]).toEqual(before);
  });

  it("appends chained receipts, verifies them against a trusted key, and catches an edit", async () => {
    const io = quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    expect(await inspectSigned()).toBe(0);
    expect(await inspectSigned()).toBe(0);
    expect(io.out()).toMatch(/receipt 2 signed by ed25519:/);
    const lines = readFileSync(path.join(dir, "receipts.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);

    expect(await run(["padlock", "verify", "receipts.jsonl", "--trusted-key", "key.pub.pem"], dir)).toBe(0);
    expect(io.out()).toMatch(/receipts OK: 2 receipt\(s\)/);
    const keyId = JSON.parse(lines[0]).signer.keyId;
    expect(await run(["padlock", "verify", "receipts.jsonl", "--trusted-key", keyId], dir)).toBe(0);

    expect(await run(["padlock", "keygen", "--out", "other"], dir)).toBe(0);
    expect(await run(["padlock", "verify", "receipts.jsonl", "--trusted-key", "other.pub.pem"], dir)).toBe(1);
    // verify documents 0 valid, 1 not: a bad key, a missing file argument or an unknown option is 1 too.
    expect(await run(["padlock", "verify", "receipts.jsonl", "--trusted-key", "not a key"], dir)).toBe(1);
    expect(await run(["padlock", "verify"], dir)).toBe(1);
    expect(await run(["padlock", "verify", "receipts.jsonl", "--bogus"], dir)).toBe(1);

    const edited = JSON.parse(lines[0]);
    edited.report.padlock = "red";
    writeFileSync(path.join(dir, "edited.jsonl"), `${JSON.stringify(edited)}\n${lines[1]}\n`);
    expect(await run(["padlock", "verify", "edited.jsonl"], dir)).toBe(1);
    expect(io.out()).toMatch(/receipts INVALID/);

    // A broken log is never extended.
    writeFileSync(path.join(dir, "receipts.jsonl"), `${JSON.stringify(edited)}\n${lines[1]}\n`);
    expect(await inspectSigned()).toBe(1);
    expect(io.err()).toMatch(/does not verify, so nothing was appended/);
    expect(readFileSync(path.join(dir, "receipts.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("keeps --sign and --receipts together and rejects a non-Ed25519 key", async () => {
    const io = quiet();
    expect(await run(["padlock", "inspect", "--sign", "key.pem", "--", process.execPath, FIXTURE], dir)).toBe(2);
    expect(io.err()).toMatch(/go together/);
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(path.join(dir, "key.pem"), rsa.privateKey.export({ format: "pem", type: "pkcs8" }).toString());
    expect(await inspectSigned()).toBe(1);
    expect(io.err()).toMatch(/must be Ed25519/);
    expect(existsSync(path.join(dir, "receipts.jsonl"))).toBe(false);
  });

  it("still verifies a plain report, and says a report cannot show who ran it", async () => {
    const io = quiet();
    expect(await run(["padlock", "inspect", "--out", "report.json", "--", process.execPath, FIXTURE], dir)).toBe(0);
    expect(await run(["padlock", "verify", "report.json"], dir)).toBe(0);
    expect(io.out()).toMatch(/does not show who ran the check/);
    expect(await run(["padlock", "keygen"], dir)).toBe(0);
    expect(await run(["padlock", "verify", "report.json", "--trusted-key", "padlock-key.pub.pem"], dir)).toBe(1);
  });

  it("replays a receipt: same server is SAME, a drifted or broken server is DIFFERENT", async () => {
    const io = quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    expect(await inspectSigned()).toBe(0);

    expect(await run(["padlock", "replay", "receipts.jsonl", "--", process.execPath, FIXTURE], dir)).toBe(0);
    expect(io.out()).toMatch(/replay: SAME/);

    expect(await run(["padlock", "replay", "receipts.jsonl", "--", process.execPath, FIXTURE, "--variant", "drift"], dir)).toBe(2);
    expect(io.out()).toMatch(/surface echo: changed since the receipt: description/);

    expect(await run(["padlock", "replay", "receipts.jsonl", "--json", "--", process.execPath, FIXTURE, "--variant", "broken"], dir)).toBe(2);
    const json = JSON.parse(io.out().slice(io.out().lastIndexOf('{\n  "receipt"')));
    expect(json.same).toBe(false);
    expect(json.padlock).toEqual({ before: "green", after: "red" });
    expect(json.outcomeChanges.some((d: { tool: string; after: string }) => d.tool === "echo" && d.after === "fail")).toBe(true);
  });

  it("replay needs the target again, honours --trusted-key, and refuses a tampered log", async () => {
    const io = quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    expect(await run(["padlock", "keygen", "--out", "other"], dir)).toBe(0);
    expect(await inspectSigned()).toBe(0);

    // Exit 2 is kept for "a different outcome"; every error, usage errors included, is 1.
    expect(await run(["padlock", "replay", "receipts.jsonl"], dir)).toBe(1);
    expect(io.err()).toMatch(/never runs a command or contacts a URL taken from the receipt/);
    expect(await run(["padlock", "replay"], dir)).toBe(1);
    expect(await run(["padlock", "replay", "receipts.jsonl", "--bogus", "--", process.execPath, FIXTURE], dir)).toBe(1);
    expect(await run(["padlock", "replay", "receipts.jsonl", "--timeout", "0", "--", process.execPath, FIXTURE], dir)).toBe(1);
    expect(await run(["padlock", "replay", "receipts.jsonl", "--trusted-key", "not a key", "--", process.execPath, FIXTURE], dir)).toBe(1);
    expect(await run(["padlock", "replay", "receipts.jsonl", "--seq", "9", "--", process.execPath, FIXTURE], dir)).toBe(1);
    expect(await run(["padlock", "replay", "receipts.jsonl", "--trusted-key", "other.pub.pem", "--", process.execPath, FIXTURE], dir)).toBe(1);
    expect(io.err()).toMatch(/not a trusted key/);

    // Tamper with a field that leaves the replay itself able to run, so only the integrity check can stop it.
    const r = JSON.parse(readFileSync(path.join(dir, "receipts.jsonl"), "utf8"));
    r.issuedAt = "2000-01-01T00:00:00.000Z";
    writeFileSync(path.join(dir, "receipts.jsonl"), `${JSON.stringify(r)}\n`);
    const errBefore = io.err().length;
    expect(await run(["padlock", "replay", "receipts.jsonl", "--", process.execPath, FIXTURE], dir)).toBe(1);
    const err = io.err().slice(errBefore);
    expect(err).toMatch(/refusing to replay/);
    expect(err).toMatch(/receiptSha256 mismatch/);
    expect(io.out()).not.toMatch(/replay: (SAME|DIFFERENT)/);
  });

  it("will not replay a run that called write tools unless --allow-write is given again", async () => {
    const io = quiet();
    const log = path.join(dir, "calls.log");
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    expect(await run(["padlock", "inspect", "--probe", "--allow-write", "--sign", "key.pem", "--receipts", "receipts.jsonl", "--", process.execPath, FIXTURE], dir)).toBe(0);
    expect(JSON.parse(readFileSync(path.join(dir, "receipts.jsonl"), "utf8")).run.allowWrite).toBe(true);
    expect(await run(["padlock", "replay", "receipts.jsonl", "--", process.execPath, FIXTURE, "--log", log], dir)).toBe(1);
    expect(io.err()).toMatch(/pass --allow-write again/);
    expect(existsSync(log)).toBe(false);

    const log2 = path.join(dir, "calls2.log");
    expect(await run(["padlock", "replay", "receipts.jsonl", "--allow-write", "--", process.execPath, FIXTURE, "--log", log2], dir)).toBe(0);
    expect(io.out()).toMatch(/replay: SAME/);
    expect(readFileSync(log2, "utf8")).toMatch(/^wipe$/m);
  });

  it("normalises a pretty-printed log or one with no final newline instead of corrupting it", async () => {
    quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    expect(await inspectSigned()).toBe(0);
    const file = path.join(dir, "receipts.jsonl");
    writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, "utf8")), null, 2));
    expect(await inspectSigned()).toBe(0);
    writeFileSync(file, readFileSync(file, "utf8").trimEnd());
    expect(await inspectSigned()).toBe(0);
    const lines = readFileSync(file, "utf8").split("\n");
    expect(lines.at(-1)).toBe("");
    expect(lines.slice(0, -1).map((l) => JSON.parse(l).seq)).toEqual([1, 2, 3]);
    expect(await run(["padlock", "verify", "receipts.jsonl", "--trusted-key", "key.pub.pem"], dir)).toBe(0);
  });

  it("keeps two runs that finish together from dropping a receipt", async () => {
    quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    const codes = await Promise.all([inspectSigned(), inspectSigned(), inspectSigned()]);
    expect(codes).toEqual([0, 0, 0]);
    const lines = readFileSync(path.join(dir, "receipts.jsonl"), "utf8").trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).seq)).toEqual([1, 2, 3]);
    expect(await run(["padlock", "verify", "receipts.jsonl", "--trusted-key", "key.pub.pem"], dir)).toBe(0);
    expect(existsSync(path.join(dir, "receipts.jsonl.lock"))).toBe(false);
  });

  it("refuses to write while another run holds the lock, and then moves neither the log nor the snapshot", async () => {
    const io = quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    expect(await inspectSigned()).toBe(0);
    const file = path.join(dir, "receipts.jsonl");
    const logBefore = readFileSync(file, "utf8");
    writeFileSync(`${file}.lock`, "");
    const args = ["padlock", "inspect", "--probe", "--snapshot", "snap.json", "--sign", "key.pem", "--receipts", "receipts.jsonl", "--", process.execPath, FIXTURE];
    expect(await run(args, dir)).toBe(1);
    expect(io.err()).toMatch(/another padlock run is writing this log/);
    expect(readFileSync(file, "utf8")).toBe(logBefore);
    expect(existsSync(path.join(dir, "snap.json"))).toBe(false);
    expect(existsSync(`${file}.lock`)).toBe(true);
  }, 20_000);

  it("refuses an append that would make the log invalid, such as a clock that went backwards", async () => {
    const io = quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    expect(await inspectSigned()).toBe(0);
    const file = path.join(dir, "receipts.jsonl");
    // Re-sign the existing receipt as if it had been made in the future, so this machine's clock is behind it.
    const first = JSON.parse(readFileSync(file, "utf8")) as Receipt;
    const future = createReceipt({
      report: first.report,
      snapshot: first.snapshot,
      run: first.run,
      privateKey: loadPrivateKey(readFileSync(path.join(dir, "key.pem"), "utf8")),
      now: () => new Date("2999-01-01T00:00:00.000Z"),
    });
    writeFileSync(file, `${JSON.stringify(future)}\n`);
    expect(await inspectSigned()).toBe(1);
    expect(io.err()).toMatch(/new receipt would not verify, so nothing was appended/);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
    expect(await run(["padlock", "verify", "receipts.jsonl"], dir)).toBe(0);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("refuses an --out or --snapshot that would overwrite the receipt log or the signing key", async () => {
    const io = quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    expect(await inspectSigned()).toBe(0);
    const file = path.join(dir, "receipts.jsonl");
    const logBefore = readFileSync(file, "utf8");
    const keyBefore = readFileSync(path.join(dir, "key.pem"), "utf8");
    const signed = (...opts: string[]) =>
      run(["padlock", "inspect", "--probe", "--sign", "key.pem", "--receipts", "receipts.jsonl", ...opts, "--", process.execPath, FIXTURE], dir);
    expect(await signed("--out", "receipts.jsonl")).toBe(2);
    expect(io.err()).toMatch(/--out and --receipts name the same file/);
    expect(await signed("--out", "key.pem")).toBe(2);
    expect(await signed("--snapshot", "receipts.jsonl")).toBe(2);
    if (process.platform !== "win32") {
      symlinkSync(file, path.join(dir, "alias.jsonl"));
      expect(await signed("--out", "alias.jsonl")).toBe(2);
    }
    expect(readFileSync(file, "utf8")).toBe(logBefore);
    expect(readFileSync(path.join(dir, "key.pem"), "utf8")).toBe(keyBefore);
    expect(await signed("--out", "report.json")).toBe(0);
  });

  it.skipIf(process.platform === "win32")("names the receipt log, not the key, when the log cannot be read", async () => {
    const io = quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    mkdirSync(path.join(dir, "receipts.jsonl"));
    expect(await inspectSigned()).toBe(1);
    expect(io.err()).toMatch(/could not read receipts\.jsonl/);
    expect(io.err()).not.toMatch(/could not read key\.pem/);
  });

  it.skipIf(process.platform === "win32")("returns 1 instead of crashing when the private key cannot be written", async () => {
    const io = quiet();
    symlinkSync(path.join(dir, "nowhere", "x"), path.join(dir, "dangling.pem"));
    expect(await run(["padlock", "keygen", "--out", "dangling"], dir)).toBe(1);
    expect(io.err()).toMatch(/could not write dangling\.pem/);
    expect(existsSync(path.join(dir, "dangling.pub.pem"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("leaves no half key pair behind when the public key cannot be written", async () => {
    const io = quiet();
    // A dangling symlink passes the "already exists" check but makes the exclusive write fail.
    symlinkSync(path.join(dir, "nowhere", "x"), path.join(dir, "half.pub.pem"));
    expect(await run(["padlock", "keygen", "--out", "half"], dir)).toBe(1);
    expect(io.err()).toMatch(/could not write half\.pub\.pem/);
    expect(existsSync(path.join(dir, "half.pem"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("keeps the receipt log's permissions when it rewrites it", async () => {
    quiet();
    expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
    expect(await inspectSigned()).toBe(0);
    const file = path.join(dir, "receipts.jsonl");
    chmodSync(file, 0o600);
    expect(await inspectSigned()).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
