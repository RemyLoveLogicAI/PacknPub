# PacknPub

[![npm](https://img.shields.io/npm/v/packnpub)](https://www.npmjs.com/package/packnpub)
[![CI](https://github.com/RemyLoveLogicAI/PacknPub/actions/workflows/ci.yml/badge.svg)](https://github.com/RemyLoveLogicAI/PacknPub/actions/workflows/ci.yml)

Evidence-backed release standard for Node packages: npm, GitHub Releases, GitHub Packages, and Homebrew.

```bash
npx packnpub init --yes
```

Or with Homebrew: `brew install RemyLoveLogicAI/tap/packnpub`

## What `init` adds

| File | Purpose |
| --- | --- |
| `.github/workflows/ci.yml` | Lint, test, build and cross-platform tarball smoke test (Linux/macOS/Windows × Node 20/22/24) |
| `.github/workflows/release.yml` | Tag `v*.*.*` → verify → npm (OIDC) → GitHub Packages → GitHub Release + checksums → Homebrew bump |
| `scripts/verify-release.mjs` | Cross-platform pre-publish gate (Node; no bash required) |
| `scripts/verify-release.sh` | Legacy bash gate kept for older adopters |
| `scripts/homebrew/<bin>.rb` | Seed formula, copied into your tap on first release |
| `.packnpub/state.json` | Contract/template versions and SHA-256 of managed files |

It also fills in missing `package.json` fields (`repository`, `files`, `engines`, `publishConfig`, `scripts.verify`) and never overwrites what you set.

Re-running `init` is safe: existing files are skipped unless you pass `--force`.
After writing files, `init` runs `doctor` and prints a scorecard — when everything passes, run `npm run build` if `files` includes `dist`, commit the scaffold, then `npx packnpub verify --skip-tag` (or add `--skip-git` for an initial check on a dirty tree). A missing `package-lock.json` is a FAIL: create it with `npm install` before verify.

## Commands

```text
packnpub init      Add CI, release workflow, verify scripts, Homebrew formula and state; prints a doctor scorecard
packnpub check     Machine-readable conformance gate (PASS / FAIL / HOLD)
packnpub doctor    Local readiness and workflow hardening checks
packnpub diff      Preview unified diffs and drift against the current contract
packnpub upgrade   Safely upgrade managed templates (halts on conflicts; backs up first)
packnpub rollback  Restore the latest pre-upgrade backup snapshot
packnpub verify    Pre-publish gate (pack, isolated install, smoke test)
packnpub padlock   Check an MCP server's tools against their declared schemas
```

`init` options: `--yes`, `--owner <name>`, `--targets npm,github-release,github-packages,homebrew`, `--force`, `--dry-run`, `--json`.
Never prompts when stdin is not a TTY or `CI` is set. `homebrew` requires `npm`.

Docs: [REFERENCE_STANDARD.md](docs/REFERENCE_STANDARD.md), [MIGRATION.md](docs/MIGRATION.md), [SECURITY.md](docs/SECURITY.md).

## MCP Padlock (preview)

`packnpub padlock inspect` connects to an MCP server, lists its tools and checks that they behave as their schemas declare. It writes a dated JSON report that says exactly what was checked, with a SHA-256 over the report.

```bash
# stdio server: surface checks only (nothing is called)
npx packnpub padlock inspect -- node ./server.js

# also call read-only tools with schema-valid and schema-forbidden inputs
npx packnpub padlock inspect --probe --snapshot padlock.snapshot.json --out padlock.report.json -- node ./server.js

# Streamable HTTP server
npx packnpub padlock inspect --probe --url http://127.0.0.1:3000/mcp --header "Authorization: Bearer $TOKEN"

npx packnpub padlock verify padlock.report.json
```

| Check | What it means |
| --- | --- |
| surface | `tools/list` names are unique and `inputSchema`/`outputSchema` are object schemas |
| drift | names, descriptions, schemas or annotations changed since `--snapshot` |
| probe-valid | (`--probe`) a schema-valid input is accepted without a crash, hang or invalid-params error |
| output | (`--probe`) `structuredContent` matches `outputSchema`, or `content` is a well-formed content array |
| probe-invalid | (`--probe`) inputs the schema forbids get a clean JSON-RPC error or `isError`, not a crash or a success |

Padlock: green (all passed, exit 0), amber (drift or warnings, exit 2), red (a contract was broken or the server could not be inspected, exit 1).
Only tools marked `readOnlyHint` are called; `--allow-write` calls the rest and is meant only for a sandbox you own. Only inspect servers you run or have permission to test.
Header values, URL credentials and query strings, and secret-looking args are never written to the report.

A green padlock means the tools matched their own declared schemas for the listed checks at the stated time. It is **not** a security review and does not mean a server is safe.

### Signed receipts and replay

A report's embedded SHA-256 only shows it was not changed when you compare it with a digest you got some other way, since anyone who edits the report can recompute it. A signed receipt shows **which key signed the check**, and chains each run to the one before it.

```bash
# once: make an Ed25519 key pair (keep padlock-key.pem out of git; share padlock-key.pub.pem or the key id)
npx packnpub padlock keygen

# each run appends one signed receipt to a JSON Lines log
npx packnpub padlock inspect --probe --sign padlock-key.pem --receipts padlock.receipts.jsonl -- node ./server.js

# anyone with the public key can check every receipt, the chain, and who signed
npx packnpub padlock verify padlock.receipts.jsonl --trusted-key padlock-key.pub.pem

# re-run the newest receipt (or --seq n) against the server and compare surface and outcomes
npx packnpub padlock replay padlock.receipts.jsonl -- node ./server.js
```

Each receipt holds the full report, the `tools/list` snapshot it was made from, the run options, the hash of the receipt before it, and an Ed25519 signature. Signing uses Node's built-in crypto; there are no new dependencies.

- `verify` without `--trusted-key` checks that nothing was changed and names the key that signed, but it can't say whose key that is. `--trusted-key` pins the key; tying that key to a person or a machine is up to you (for example, publish the key id where people already trust you).
- A chain shows no receipt was changed, removed from the middle or reordered. It can't show that the newest receipts were cut off the end, so compare the newest `seq` with what you expect.
- `replay` never starts a command or contacts a URL taken from the receipt: you give the target again. A run that used `--allow-write` replays only with `--allow-write` given again.
- Exit codes: `verify` 0 valid, 1 not; `replay` 0 same outcome, 2 different, 1 any error (usage, target, key, or a receipt that does not verify).
- Signed runs take a short lock (`<log>.lock`) while they add their receipt, so runs that finish together keep every receipt. If a run is interrupted and leaves the lock behind, remove it once no run is active.

## First release checklist

1. Keep the GitHub repo **public** for open packages (npm provenance / trusted publishing expect that for free provenance).
2. Sign in to npm with an account that can publish the package name: `npm login` (do not commit tokens; `E401` means the token is missing or invalid).
3. `npx packnpub init && npx packnpub check --local-only && npx packnpub doctor`
4. Ensure `package-lock.json` exists, commit the generated files, then `npm run build && npx packnpub verify --skip-tag` (use `--skip-git` only for a throwaway initial check)
5. First publish by hand — trusted publishing can only be configured after the package exists on npm. `init` sets `publishConfig.provenance: true`, which fails outside CI, so skip provenance for this bootstrap publish: `npm publish --access public --provenance=false` (or temporarily unset `publishConfig.provenance`). Re-enable provenance before the trusted-publisher / release.yml path.
6. On npmjs.com: package Settings → Trusted Publisher → GitHub Actions, workflow `release.yml`, environment `release`.
7. In GitHub: create the `release` environment. For Homebrew, create `<owner>/homebrew-tap` and add a `HOMEBREW_TAP_TOKEN` secret (fine-grained token with write access to that repo only).
8. From then on: `npm version patch && git push --follow-tags` (release.yml publishes via OIDC; no `NPM_TOKEN` secret).

A passing verify gate does **not** authorize publish. Publish still needs an explicit human “yes”.

## Uninstall

Delete the files listed above and `.packnpub/`. PacknPub has no runtime dependencies.

## License

MIT
