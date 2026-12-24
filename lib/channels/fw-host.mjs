import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManifestError, PackageError, ValidationError } from '../core/errors.mjs';
import { publishRelease } from '../core/publisher.mjs';
import { parseSemverStrict, readVersionSource, resolveGitOriginRepo } from '../core/semver.mjs';

export const DEFAULT_FW_HOST_ID = 'fast-window';
export const DEFAULT_FW_HOST_NAME = 'Fast Window';
export const DEFAULT_FW_HOST_INDEX_REPO = 'eucli-projects/fast-window-plugins-download';
export const DEFAULT_FW_HOST_INDEX_BRANCH = 'main';
export const DEFAULT_FW_HOST_INDEX_FILE = 'catalog.json';

/**
 * Cross-verify strict 3-segment SemVer across `package.json`, `src-tauri/Cargo.toml`,
 * and `src-tauri/tauri.conf.json`.
 */
export function readFwHostVersion(repoDir) {
  const pkgVer = readVersionSource(repoDir, 'package.json', 'version');
  const cargoVer = readVersionSource(repoDir, 'src-tauri/Cargo.toml', 'package.version');
  const tauriVer = readVersionSource(repoDir, 'src-tauri/tauri.conf.json', 'version');

  const strictPkg = parseSemverStrict(pkgVer);
  if (!strictPkg) {
    throw new ManifestError(`package.json version 必须是严格三段式 SemVer：${pkgVer}`);
  }
  if (cargoVer !== strictPkg || tauriVer !== strictPkg) {
    throw new ManifestError(
      `宿主多处版本号不一致：package.json=${pkgVer}，src-tauri/Cargo.toml=${cargoVer}，src-tauri/tauri.conf.json=${tauriVer}`,
    );
  }
  return strictPkg;
}

function findSingleMsi(artifactDir) {
  const resolved = path.resolve(artifactDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new PackageError(`宿主 MSI 产物目录不存在：${resolved}`);
  }
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.msi')) found.push(full);
    }
  };
  walk(resolved);
  if (found.length !== 1) {
    throw new PackageError(
      `期望在 ${resolved} 中找到恰好 1 个 .msi 文件，实际找到 ${found.length} 个`,
    );
  }
  return found[0];
}

/**
 * Verify and stage the FastWindow host MSI under standardized asset filename
 * `fast-window-<version>-windows-x64.msi`.
 */
export function stageAndVerifyFwHostMsi({ repoDir, msiPath = '', artifactDir = '', outDir }) {
  const version = readFwHostVersion(repoDir);
  let sourcePath = '';
  if (msiPath) {
    sourcePath = path.resolve(msiPath);
  } else if (artifactDir) {
    sourcePath = findSingleMsi(artifactDir);
  } else {
    throw new ValidationError('fw-host 必须提供 --msi <path> 或 --artifact-dir <dir>');
  }

  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
    throw new PackageError(`宿主 MSI 文件不存在：${sourcePath}`);
  }
  if (!sourcePath.toLowerCase().endsWith('.msi')) {
    throw new PackageError(`宿主安装包必须是 .msi 文件：${sourcePath}`);
  }
  const stat = fs.statSync(sourcePath);
  if (stat.size <= 0) {
    throw new PackageError(`宿主 MSI 文件为空：${sourcePath}`);
  }
  if (!path.basename(sourcePath).includes(version)) {
    throw new PackageError(
      `宿主 MSI 文件名（${path.basename(sourcePath)}）未包含声明版本号 ${version}`,
    );
  }

  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  const assetName = `fast-window-${version}-windows-x64.msi`;
  const stagedPath = path.join(resolvedOut, assetName);
  fs.copyFileSync(sourcePath, stagedPath);

  return {
    id: DEFAULT_FW_HOST_ID,
    name: DEFAULT_FW_HOST_NAME,
    version,
    assetName,
    stagedPath,
    sizeBytes: stat.size,
  };
}

export async function runFwHostRelease(options, apiClient) {
  const repoDir = path.resolve(options.repoDir || '.');
  const releaseRepo = options.releaseRepo || resolveGitOriginRepo(repoDir);
  const indexRepo = options.indexRepo || DEFAULT_FW_HOST_INDEX_REPO;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-fw-host-'));

  try {
    const staged = stageAndVerifyFwHostMsi({
      repoDir,
      msiPath: options.msiPath || '',
      artifactDir: options.artifactDir || '',
      outDir,
    });

    const entryTemplate = {
      id: '{{id}}',
      name: staged.name,
      version: '{{version}}',
      platforms: {
        windows: {
          installerType: 'msi',
          downloadUrl: '{{downloadUrl}}',
          sha256: '{{sha256}}',
          sizeBytes: '{{sizeBytes}}',
        },
      },
    };

    const historyEntryTemplate = {
      version: '{{version}}',
      publishedAt: '{{generatedAt}}',
      releaseUrl: '{{releaseUrl}}',
      platforms: {
        windows: {
          installerType: 'msi',
          downloadUrl: '{{downloadUrl}}',
          sha256: '{{sha256}}',
          sizeBytes: '{{sizeBytes}}',
        },
      },
    };

    const publishResult = await publishRelease(apiClient, {
      releaseRepo,
      id: staged.id,
      version: staged.version,
      tagTemplate: 'vhost-{version}',
      name: `vhost-${staged.version}`,
      body: `Fast Window Host v${staged.version}`,
      assets: [staged.stagedPath],
      entryTemplate,
      historyEntryTemplate,
      dryRun: Boolean(options.dryRun),
      force: Boolean(options.force),
      index: options.noIndex
        ? { mode: 'none' }
        : {
            mode: 'top-level-object',
            repo: indexRepo,
            branch: options.indexBranch || DEFAULT_FW_HOST_INDEX_BRANCH,
            file: options.indexFile || DEFAULT_FW_HOST_INDEX_FILE,
            objectField: 'host',
            versionField: 'version',
            timestampField: 'generatedAt',
            historyField: 'versions',
            requireExistingIndex: true,
          },
    });

    return {
      channel: 'fw-host',
      ...publishResult,
    };
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}
