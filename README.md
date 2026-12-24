# release-workflows (Pure Universal Release Core)

Layer-1 **pure, domain-agnostic, zero-dependency** Node.js release core library and declarative spec CLI.

## Role & Strict Boundary

This repository contains **ONLY** generic physical release primitives:

- **Typed Fail-Fast Errors & Org Token Diagnostics** (`lib/core/errors.mjs`): distinguishes missing org secrets vs. repos outside the target index organization and prints actionable transfer instructions.
- **Strict SemVer & Path/Slug Validation** (`lib/core/semver.mjs`): 3-segment SemVer parsing & numeric comparison, safe relative-path guards, GitHub `owner/repo` parsing, `.json`/`.toml` version readers, bounded version-token matching.
- **Deterministic Archives & Checksums** (`lib/core/zip.mjs`, `lib/core/tar.mjs`, `lib/core/sha256.mjs`): byte-deterministic ZIP 2.0 and POSIX USTAR `.tar.gz` packing/unpacking (symlink & traversal rejection, CRC32 & checksum verification).
- **GitHub REST Client** (`lib/core/github-api.mjs`): dual-token (`GITHUB_TOKEN` + `INDEX_REPO_TOKEN`) pure `fetch()` client with bounded retries on transient 5xx/network errors.
- **Static JSON Index Engine** (`lib/core/index-engine.mjs`): monotonic SemVer policy enforcement + atomic transformations for `aggregate-array`, `aggregate-history`, and `top-level-object` static JSON indices with full version history.
- **Atomic Publisher Transaction** (`lib/core/publisher.mjs`): token preflight, remote index preflight, Release & asset upload, optimistic concurrency retry on HTTP `409 Conflict`, and automatic rollback of newly created releases/tags/assets on failure.

**Strictly forbidden here**: any product name, domain packaging rule, shelf repository name, or ecosystem-specific workflow. Each domain maintains its own isolated Layer-2 domain release repository that imports this core dynamically at runtime via `lib/index.mjs`.

## Programmatic API

```js
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const core = await import(pathToFileURL(path.resolve(coreDir, 'lib', 'index.mjs')).href);
// core.publishRelease, core.GitHubApiClient, core.packZipDir, core.packTarGzDir, ...
```

## Generic Spec CLI

```bash
# Dry-run an atomic release + index update from a declarative JSON spec
node bin/publish.mjs publish --spec path/to/spec.json --dry-run --json

# Inspect any remote static JSON index file
node bin/publish.mjs inspect-index --index-repo owner/index-repo --index-file catalog.json
```

## Testing

```bash
npm test
```
