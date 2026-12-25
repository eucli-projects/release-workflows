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

## Testing

```bash
npm test
```
