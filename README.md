# release-workflows

Universal GitHub Actions reusable release workflows and zero-dependency pure Node.js ESM (`>=20`) release engine for the `eucli-projects` ecosystem.

## Architecture

- **Zero external private CLI dependencies**: Business repositories build and test themselves natively, then invoke a reusable workflow from this repository (default cloud mode) or run `bin/release.mjs` directly with Node.js (optional local mode). Retired legacy tools (`eucli-release`, `fw-release-protocol`, `eucli-cli-release-protocol`) are no longer used anywhere.
- **Source-repo self-publishing + pure central index shelves**: Every release asset is uploaded to its own source repository's GitHub Releases (`GITHUB_TOKEN`), and only metadata pointers are committed atomically to the channel's pure central index repository (`INDEX_REPO_TOKEN`).
- **Unified organization secret + fail-fast self-guided diagnostics**: All public repositories in `eucli-projects` automatically inherit the organization-level Actions secret `INDEX_REPO_TOKEN`. If a repository is outside `eucli-projects` or lacks the secret, the publisher fails fast before uploading any Release assets and prints root-cause diagnostics with copy-pasteable remediation commands.
- **Manual trigger only**: Releases are strictly triggered manually via `workflow_dispatch` (never on `push` or `pull_request`), with `dry_run` preview and explicit `force` overwrite semantics.

## Four Release Channels (Default Cloud Mode)

| Channel | Reusable Workflow | Pure Index Shelf |
| --- | --- | --- |
| Eucli CLI | `eucli-projects/release-workflows/.github/workflows/release-cli.yml@main` | `eucli-projects/eucli-cli-release` (`catalog.json`) |
| FastWindow App | `eucli-projects/release-workflows/.github/workflows/release-fw-app.yml@main` | `eucli-projects/fast-window-plugins-download` (`catalog.json`) |
| Box AI Tool / System Plugin | `eucli-projects/release-workflows/.github/workflows/release-box-artifact.yml@main` | `eucli-projects/eucli-box-series-release` (`release-catalog/index.json`) |
| Compute Pilot Plugin | `eucli-projects/release-workflows/.github/workflows/release-cp-plugin.yml@main` | `eucli-projects/compute-pilot-plugins` (`catalog.json`) |

Triggering a release from any business repository (default cloud mode):

```bash
# Dry-run preview (builds, packages, verifies, and preflights remote index without mutating GitHub)
gh workflow run release.yml -f dry_run=true

# Live release (builds on GitHub Actions, publishes to source repo Releases, updates central index)
gh workflow run release.yml
```

*(Multi-artifact repositories expose channel-specific workflow files such as `release-app.yml` / `release-cli.yml` or required inputs such as `-f artifact_id=<id>` / `-f plugin_id=<id>`.)*

## Optional Local Mode (Same Zero-Dependency Engine)

When explicitly asked to release from a local machine instead of GitHub Actions, run the exact same Node.js (`>=20`) engine directly — **do not install or invoke retired external CLIs**:

```bash
# Prerequisites for live local publish (not required for --dry-run):
#   GITHUB_TOKEN     -> write access to the source repository's Releases (or `gh auth token`)
#   INDEX_REPO_TOKEN -> write access to the target pure index repository
#
# Replace <release-workflows> with your local checkout path of eucli-projects/release-workflows.

# 1. Eucli CLI (1-3 prebuilt platform binaries)
node <release-workflows>/bin/release.mjs cli \
  --repo <source-repo-dir> \
  --platform windows-x86_64=<path-to-exe> \
  --dry-run

# 2. FastWindow App (prebuilt raw app zip)
node <release-workflows>/bin/release.mjs fw-app \
  --repo <source-repo-dir> \
  --app-dir . \
  --raw-zip <path-to-raw-zip> \
  --dry-run

# 3. Box AI Tool or System Plugin (builds & verifies from source)
node <release-workflows>/bin/release.mjs box-artifact \
  --repo <source-repo-dir> \
  --kind tool \
  --id <artifact-id> \
  --dry-run

# 4. Compute Pilot Plugin (builds & verifies from source)
node <release-workflows>/bin/release.mjs cp-plugin \
  --repo <source-repo-dir> \
  --id <plugin-id> \
  --dry-run
```

Remove `--dry-run` for live execution, or pass `--force` to overwrite an existing same-version tag and index snapshot.

## Testing

```bash
npm test
```
