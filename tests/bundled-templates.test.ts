import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readTemplate, render, TARGETS, TEMPLATES_DIR } from "../src/templates.js";

// Every file shipped under templates/, as a path relative to TEMPLATES_DIR.
function bundledTemplates(dir = TEMPLATES_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? bundledTemplates(full) : [path.relative(TEMPLATES_DIR, full).split(path.sep).join("/")];
  });
}

const vars = {
  PKG: "@acme/widget",
  BIN: "widget",
  OWNER: "acme",
  REPO: "widget",
  VERSION: "1.2.3",
  UNSCOPED: "widget",
  FORMULA_CLASS: "Widget",
  DESCRIPTION: "widget command-line tool",
  LICENSE: "MIT",
};

// The empty set, each target alone, and all targets together.
const targetSets: string[][] = [[], ...TARGETS.map((t) => [t]), [...TARGETS]];

const templates = bundledTemplates();

describe("bundled templates", () => {
  it("ships the files init writes", () => {
    expect(templates).toEqual(
      expect.arrayContaining(["workflows/ci.yml", "workflows/release.yml", "scripts/verify-release.sh", "homebrew/formula.rb"]),
    );
  });

  describe.each(templates)("%s", (file) => {
    const source = readTemplate(file);

    it("is committed with LF line endings", () => {
      // readTemplate() normalizes CRLF, so check the bytes on disk (.gitattributes forces eol=lf).
      expect(readFileSync(path.join(TEMPLATES_DIR, file), "utf8")).not.toContain("\r");
    });

    it("only uses block names that are real targets", () => {
      const names = [...source.matchAll(/^[ \t]*# (?:>>>|<<<) ([\w-]+)$/gm)].map((m) => m[1]);
      for (const name of names) expect(TARGETS).toContain(name);
    });

    it("has a matching close marker for every open marker", () => {
      const opens = [...source.matchAll(/^[ \t]*# >>> ([\w-]+)$/gm)].map((m) => m[1]).sort();
      const closes = [...source.matchAll(/^[ \t]*# <<< ([\w-]+)$/gm)].map((m) => m[1]).sort();
      expect(closes).toEqual(opens);
    });

    it.each(targetSets.map((set) => [set.join(",") || "(none)", set] as const))(
      "renders cleanly with targets %s",
      (_label, enabled) => {
        const out = render(source, vars, enabled);
        expect(out).not.toMatch(/^[ \t]*# (?:>>>|<<<) /m);
        expect(out).not.toMatch(/\{\{\w+\}\}/);
      },
    );
  });
});
