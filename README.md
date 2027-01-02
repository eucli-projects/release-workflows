# release-workflows (Pure Universal Release Core)

Layer-1 **pure, domain-agnostic, zero-dependency** Node.js release core library and declarative spec CLI.

## Role & Strict Boundary

This repository contains **ONLY** generic physical release primitives:

- **Typed Fail-Fast Errors & Org Token Diagnostics** (`lib/core/errors.mjs`): distinguishes missing org secrets vs. repos outside the target index organization and prints actionable transfer instructions.
- **Strict SemVer & Path/Slug Validation** (`lib/core/semver.mjs`): 3-segment SemVer parsing & numeric comparison, safe relative-path guards, GitHub `owner/repo` parsing, `.json`/`.toml` version readers, bounded version-token matching.
- **Deterministic Archives & Checksums** (`lib/core/zip.mjs`, `lib/core/tar.mjs`, `lib/core/sha256.mjs`): byte-deterministic ZIP 2.0 and POSIX USTAR `.tar.gz` packing/unpacking (symlink & traversal rejection, CRC32 & checksum verification).
- **GitHub REST Client** (`lib/core/github-api.mjs`): dual-token (`GITHUB_TOKEN` + `INDEX_REPO_TOKEN`) pure `fetch()` client with bounded retries, Releases/Tags queries, and redirect-following asset URL probing (`HEAD` with clean `GET Range: bytes=0-0` fallback on `405`/`403`).
- **Static JSON Index Engine** (`lib/core/index-engine.mjs`): monotonic SemVer policy enforcement + atomic transformations for `aggregate-array`, `aggregate-history`, and `top-level-object` static JSON indices with full version history.
- **Post-Publish Remote Index Verification** (`lib/core/verify-remote.mjs`): verifies pure index repo zero-artifact invariant (0 Releases & 0 Tags), re-fetches remote index to confirm persistence & historical version integrity across all 3 index modes, and enforces cross-repo release download URL origin, HTTP 2xx reachability, and exact `Content-Length` byte-size equality.
- **Atomic Publisher Transaction** (`lib/core/publisher.mjs`): token preflight, remote index preflight, Release & asset upload, optimistic concurrency retry on HTTP `409 Conflict`, automatic rollback on commit failure, and automatic post-publish remote verification on live publishes (opt-out only via `skipRemoteVerify: true`).

**Strictly forbidden here**: any product name, domain packaging rule, shelf repository name, or ecosystem-specific workflow. Each domain maintains its own isolated Layer-2 domain release repository that imports this core dynamically at runtime via `lib/index.mjs`.

## Programmatic API

```js
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const core = await import(pathToFileURL(path.resolve(coreDir, 'lib', 'index.mjs')).href);
// core.publishRelease, core.verifyRemoteIndex, core.GitHubApiClient, core.packZipDir, core.packTarGzDir, ...
```

## Generic Spec CLI

```bash
# Dry-run an atomic release + index update from a declarative JSON spec
node bin/publish.mjs publish --spec path/to/spec.json --dry-run --json

# Inspect any remote static JSON index file
node bin/publish.mjs inspect-index --index-repo owner/index-repo --index-file catalog.json

# Verify remote index integrity, zero-artifact index repo invariant, and cross-repo asset reachability
node bin/publish.mjs verify-remote --spec path/to/spec.json --json
```

## Testing & Verification

```bash
# Run Node.js unit & integration tests
npm test

# Run fast local governance + unit verification (static gates + meta self-check + Node tests + Go .dev-tools tests)
go -C .dev-tools run ./cmd/run-actions --root .. verify-fast

# Run full local verification (or run `verify-all` to route to GitHub Actions CI)
go -C .dev-tools run ./cmd/run-actions --root .. verify-all-local
```

## Complete Directory

### 1. Development & Governance Foundation ([Dev-Tools Index](.dev-tools/README.md))

| Module / Tool | Purpose | When to Read |
| --- | --- | --- |
| [Shared Support Layer (`common/`)](.dev-tools/common/README.md) | Zero-dependency Go support: isolated sessions, process-tree cleanup, zero-pollution guards, testdata engine, CI routing, cloud log archiving, and preview primitives | Extending verification atoms or testdata topics |
| [Cross-Platform Action Runner (`run-actions`)](.dev-tools/cmd/run-actions/README.md) | Executes layered actions from `eucli-run.json` sequentially or with bounded parallelism and cycle protection | Maintaining composite verification entrypoints |
| [Cloud CI Router (`ci-route`)](.dev-tools/cmd/ci-route/README.md) | Routes heavy verifications (`verify-all` / `verify-instances`) to GitHub Actions CI (auto-archiving run logs on completion) with `*-local` fallbacks | Managing cloud CI routing or offline fallback |
| [Cloud CI Log Archive (`ci-logs`)](.dev-tools/cmd/ci-logs/README.md) | Incrementally archives the latest 100 cloud CI & release full logs, job timings, and summary index locally (`ci-logs-sync`) with self-contained ignore rules | Reviewing cloud bottlenecks, flakiness, and historical failures |
| [Test Data Generator (`eucli-testdata`)](.dev-tools/cmd/eucli-testdata/README.md) | Deterministic testdata-as-code generator with external directory injection and safe cleanup | Generating isolated fixture datasets for development, testing, and debugging |

### 2. Standalone Verification Atoms (Directly Invocable with Negative Proofs)

| Atom | Purpose | Scope |
| --- | --- | --- |
| [Static Doc Check (`verify-doc-check`)](.dev-tools/cmd/verify-doc-check/README.md) | Wraps stateless `edm` for strict doc health and 1-hop reachability | Dead links, stray docs, hop depth, dependency anchors, and isolated negative proofs |
| [Static Secret Scan (`verify-secret-scan`)](.dev-tools/cmd/verify-secret-scan/README.md) | Wraps `gitleaks` across working tree, staged changes, and full Git history with `--redact` | `.gitleaks.toml` default-rule inheritance and runtime synthetic secret proof |
| [Static Lint (`verify-static-lint`)](.dev-tools/cmd/verify-static-lint/README.md) | Runs `gofmt`, `go build`, `go vet`, and `golangci-lint` on `.dev-tools` | Go build, type, and broad lint baseline gate |
| [SSOT Version Baseline (`verify-ssot`)](.dev-tools/cmd/verify-ssot/README.md) | Generic baseline + template guidance checking cross-manifest version consistency | Root manifest parsing (`package.json`, etc.) and SSOT audit checklist |
| [Multi-Stack Lint Baseline (`verify-lint-baseline`)](.dev-tools/cmd/verify-lint-baseline/README.md) | Generic baseline + template guidance scanning Rust/TS/Python strict lint configs (`LINT-09/10/11`) | Recursive multi-stack strict lint baseline and customization checklist |
| [Timeout Anti-Pattern Baseline (`verify-timeout-baseline`)](.dev-tools/cmd/verify-timeout-baseline/README.md) | Generic baseline + template guidance scanning non-test Go and JS/TS sources for hardcoded timeout literals (`AP-01`) | Repo-wide JS/TS `AbortSignal.timeout` & Go timeout literal gate + checklist |
| [Test-System Meta Self-Check (`verify-test-system`)](.dev-tools/cmd/verify-test-system/README.md) | Audits test and governance invariants across the repository | Import isolation, `CI-01`/`CI-02`, `SIZE-01`, `TPL-01`, 1-hop docs, and repo hygiene |
| [Isolation & Process-Tree Check (`verify-isolation`)](.dev-tools/cmd/verify-isolation/README.md) | Verifies concurrent isolation, lock/port conflicts, precedence, grandchild cleanup, and zero pollution | Sandbox invariants with real probe binary |
| [Testdata Baseline & E2E Check (`verify-testdata`)](.dev-tools/cmd/verify-testdata/README.md) | Generic baseline + template guidance verifying `eucli-testdata` catalog, byte-determinism, non-destructive append, path guards, and cleanup | `--static` catalog gate + template guidance in `verify-static`, full black-box lifecycle check in `verify-instances-local` |
| [Reproducible Build Check (`verify-repro-build`)](.dev-tools/cmd/verify-repro-build/README.md) | Verifies byte-identical SHA-256 outputs across dual isolated build directories and caches | Go/generic build reproducibility and archive diffing |
| [Performance Benchmark Check (`verify-benchmark`)](.dev-tools/cmd/verify-benchmark/README.md) | Warmup + multi-sample median/P95 performance gate with baseline regression check | Absolute latency bounds and regression thresholds |

### 3. Tailored Repository Placeholders (Pure-Node Release Core)

| Placeholder | Scope | Handling |
| --- | --- | --- |
| [Functional Correctness (`verify-functional`)](.dev-tools/cmd/verify-functional/README.md) | Extended business contract, error-branch, and property/fuzz testing beyond core `npm test` | Run for guidance; replace in place once property/fuzz checks land |
| [Security Policy (`verify-security-policy`)](.dev-tools/cmd/verify-security-policy/README.md) | Expanded negative corpus for archive path traversal, symlink rejection, slug sanitization, and cross-repo URL origin guards | Run for guidance; replace in place once expanded corpus lands |
| [Subprocess Safety (`verify-subprocess-safety`)](.dev-tools/cmd/verify-subprocess-safety/README.md) | Timeout, output-bound, and clean termination verification for external `git` subprocess invocations (`lib/core/semver.mjs`) | Run for guidance; replace in place when hardening subprocess helpers |
