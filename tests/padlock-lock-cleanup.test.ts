import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Makes the write of the lock's token fail once, as a full disk would, without touching any other write.
const failToken = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const writeFileSync: typeof fs.writeFileSync = (file, data, options) => {
    if (failToken.on && typeof file === "number") {
      failToken.on = false;
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    }
    return fs.writeFileSync(file, data, options);
  };
  return { ...fs, default: { ...fs, writeFileSync }, writeFileSync };
});

const { run } = await import("../src/cli.js");

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-mcp-server.mjs");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "packnpub-lock-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("removes its own lock when writing the lock's token fails, so the next run can append", async () => {
  const signed = () => run(["padlock", "inspect", "--probe", "--sign", "key.pem", "--receipts", "receipts.jsonl", "--", process.execPath, FIXTURE], dir);
  expect(await run(["padlock", "keygen", "--out", "key"], dir)).toBe(0);
  failToken.on = true;
  expect(await signed()).toBe(1);
  expect(existsSync(path.join(dir, "receipts.jsonl.lock"))).toBe(false);
  expect(await signed()).toBe(0);
});
