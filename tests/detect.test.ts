import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectProject, parseGitHubRemote, readPackageJson, unscopedName } from "../src/detect.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "packnpub-detect-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writePkg(pkg: Record<string, unknown>) {
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2));
}

function git(...args: string[]) {
  execFileSync("git", args, { cwd: dir, stdio: "ignore" });
}

describe("parseGitHubRemote", () => {
  it("handles the remote shapes git and npm produce", () => {
    expect(parseGitHubRemote("ssh://git@github.com/acme/widget.git")).toEqual({ owner: "acme", repo: "widget" });
    expect(parseGitHubRemote("https://github.com/acme/widget/")).toEqual({ owner: "acme", repo: "widget" });
    expect(parseGitHubRemote("git://github.com/acme/widget.git")).toEqual({ owner: "acme", repo: "widget" });
  });

  it("trims the trailing newline that `git remote get-url` prints", () => {
    expect(parseGitHubRemote("git@github.com:acme/widget.git\n")).toEqual({ owner: "acme", repo: "widget" });
  });

  it("keeps dots inside repo names and strips only a final .git", () => {
    expect(parseGitHubRemote("https://github.com/acme/widget.js")).toEqual({ owner: "acme", repo: "widget.js" });
    expect(parseGitHubRemote("https://github.com/acme/widget.js.git")).toEqual({ owner: "acme", repo: "widget.js" });
  });

  it("rejects URLs that are not owner/repo on GitHub", () => {
    expect(parseGitHubRemote("")).toBeUndefined();
    expect(parseGitHubRemote("https://github.com/acme")).toBeUndefined();
    expect(parseGitHubRemote("https://bitbucket.org/acme/widget.git")).toBeUndefined();
  });

  it("rejects lookalike hosts and github.com appearing outside the host", () => {
    expect(parseGitHubRemote("https://notgithub.com/acme/widget.git")).toBeUndefined();
    expect(parseGitHubRemote("git@notgithub.com:acme/widget.git")).toBeUndefined();
    expect(parseGitHubRemote("https://evil.com/github.com/acme/widget")).toBeUndefined();
    expect(parseGitHubRemote("https://github.com.evil.com/acme/widget")).toBeUndefined();
  });

  it("still accepts credentials, scheme-less hosts and any host casing", () => {
    expect(parseGitHubRemote("https://token@github.com/acme/widget.git")).toEqual({ owner: "acme", repo: "widget" });
    expect(parseGitHubRemote("github.com/acme/widget")).toEqual({ owner: "acme", repo: "widget" });
    expect(parseGitHubRemote("https://GitHub.com/Acme/Widget")).toEqual({ owner: "Acme", repo: "Widget" });
  });
});

describe("unscopedName", () => {
  it("drops an npm scope and leaves plain names alone", () => {
    expect(unscopedName("@acme/widget")).toBe("widget");
    expect(unscopedName("widget")).toBe("widget");
  });
});

describe("readPackageJson", () => {
  it("returns undefined when there is no package.json", () => {
    expect(readPackageJson(dir)).toBeUndefined();
  });

  it("parses package.json", () => {
    writePkg({ name: "widget", version: "1.2.3" });
    expect(readPackageJson(dir)).toMatchObject({ name: "widget", version: "1.2.3" });
  });

  it("throws on malformed JSON instead of guessing", () => {
    writeFileSync(path.join(dir, "package.json"), "{ not json");
    expect(() => readPackageJson(dir)).toThrow();
  });
});

describe("detectProject", () => {
  it("returns undefined without a package.json or without a name", () => {
    expect(detectProject(dir)).toBeUndefined();
    writePkg({ version: "1.0.0" });
    expect(detectProject(dir)).toBeUndefined();
  });

  it("defaults the version to 0.0.0 and leaves bin and repo unset when absent", () => {
    writePkg({ name: "widget" });
    expect(detectProject(dir)).toMatchObject({
      root: dir,
      name: "widget",
      version: "0.0.0",
      binName: undefined,
      binPath: undefined,
      owner: undefined,
      repo: undefined,
    });
  });

  it("derives the bin name from an unscoped package name when bin is a string", () => {
    writePkg({ name: "@acme/widget", version: "1.0.0", bin: "./bin/cli.js" });
    expect(detectProject(dir)).toMatchObject({ binName: "widget", binPath: "./bin/cli.js" });
  });

  it("uses the first entry when bin is a map", () => {
    writePkg({ name: "@acme/widget", bin: { wdg: "./bin/wdg.js", other: "./bin/other.js" } });
    expect(detectProject(dir)).toMatchObject({ binName: "wdg", binPath: "./bin/wdg.js" });
  });

  it("falls back to package.json repository (string or object) outside a git repo", () => {
    writePkg({ name: "widget", repository: "git+https://github.com/acme/widget.git" });
    expect(detectProject(dir)).toMatchObject({ owner: "acme", repo: "widget" });

    writePkg({ name: "widget", repository: { type: "git", url: "https://github.com/acme/gadget.git" } });
    expect(detectProject(dir)).toMatchObject({ owner: "acme", repo: "gadget" });
  });

  it("prefers the git origin remote over package.json repository", () => {
    writePkg({ name: "widget", repository: "https://github.com/stale/old-name.git" });
    git("init", "-q");
    git("remote", "add", "origin", "git@github.com:acme/widget.git");
    expect(detectProject(dir)).toMatchObject({ owner: "acme", repo: "widget" });
  });

  it("leaves owner and repo unset for a non-GitHub remote", () => {
    writePkg({ name: "widget" });
    git("init", "-q");
    git("remote", "add", "origin", "https://gitlab.com/acme/widget.git");
    expect(detectProject(dir)).toMatchObject({ owner: undefined, repo: undefined });
  });
});
