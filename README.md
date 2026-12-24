# release-workflows

Universal GitHub Actions reusable release workflows and zero-dependency pure Node.js ESM (`>=20`) release engine.

## Architecture

- **Zero external private CLI dependencies**: Business repos build and test themselves natively, then invoke a reusable workflow from this repository (or run `bin/release.mjs` locally with Node.js).
- **Source-repo self-publishing + pure central index shelves**: Every release asset is uploaded to its own source repository's GitHub Releases (`GITHUB_TOKEN`), and only metadata pointers are committed atomically to the channel's pure central index repository (`INDEX_REPO_TOKEN`).
- **Four release channels**:
  - `cli` (`.github/workflows/release-cli.yml`)
  - `fw-app` (`.github/workflows/release-fw-app.yml`)
  - `box-artifact` (`.github/workflows/release-box-artifact.yml`)
  - `cp-plugin` (`.github/workflows/release-cp-plugin.yml`)

## Testing

```bash
npm test
```
