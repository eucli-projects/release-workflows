import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManifestError, PackageError, ValidationError, VerifyError } from '../core/errors.mjs';
import { publishRelease } from '../core/publisher.mjs';
import { isSafeId, parseSemverStrict, resolveGitOriginRepo } from '../core/semver.mjs';
import { CHECKSUMS_FILE_NAME, artifactFacts, formatChecksums } from '../core/sha256.mjs';
import { packZipDir, verifyZipArchive } from '../core/zip.mjs';

export const DEFAULT_CP_INDEX_REPO = 'eucli-projects/compute-pilot-plugins';
export const DEFAULT_CP_INDEX_BRANCH = 'main';
export const DEFAULT_CP_INDEX_FILE = 'catalog.json';
const PLATFORM = 'windows-x86_64';
const FORBIDDEN_TOP_SEGMENTS = new Set(['data', 'management', '.git', 'node_modules', 'dist']);

function runCmd(command, args, { cwd, env } = {}) {
  const res = spawnSync(command, args, {
    cwd,
    env: env || process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (res.error) {
    throw new PackageError(`执行 ${command} 失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new PackageError(
      `${command} ${args.join(' ')} 失败 (exit=${res.status})：\n${res.stdout || ''}\n${res.stderr || ''}`,
    );
  }
  return String(res.stdout || '');
}

export function loadCpPluginManifest(repoDir, pluginId) {
  if (!isSafeId(pluginId)) {
    throw new ValidationError(`插件 id 不合法：${pluginId}`);
  }
  const manifestPath = path.join(repoDir, 'plugins', pluginId, 'plugin.json');
  if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
    throw new ManifestError(`插件清单不存在：${manifestPath}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new ManifestError(`解析 plugin.json 失败：${err.message}`);
  }
  if (manifest.id !== pluginId) {
    throw new ManifestError(`plugin.json id (${manifest.id}) 与目标 id (${pluginId}) 不一致`);
  }
  const version = parseSemverStrict(String(manifest.version ?? ''));
  if (!version) {
    throw new ManifestError(`正式发布仅允许三段式 SemVer（x.y.z），当前为：${manifest.version}`);
  }
  if (!(Number(manifest.protocol_version) >= 1)) {
    throw new ManifestError('plugin.json 必须声明 protocol_version >= 1');
  }
  const executable = String(manifest.executable ?? '').trim();
  if (!executable) {
    throw new ManifestError('plugin.json 缺少 executable');
  }
  return { manifestPath, manifest: { ...manifest, version, executable } };
}

export function packAndVerifyCpPlugin({
  repoDir,
  pluginId,
  outDir,
  skipProbe = false,
  prebuiltBinPath = '',
}) {
  const { manifestPath, manifest } = loadCpPluginManifest(repoDir, pluginId);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `rw-cp-plugin-${pluginId}-`));
  const pkgDir = path.join(tmpDir, 'pkg');
  fs.mkdirSync(pkgDir, { recursive: true });

  try {
    const binPath = path.join(pkgDir, manifest.executable);
    if (prebuiltBinPath) {
      fs.copyFileSync(prebuiltBinPath, binPath);
    } else {
      const cmdPkg = `./cmd/${pluginId}-plugin`;
      const mainGo = path.join(repoDir, 'cmd', `${pluginId}-plugin`, 'main.go');
      if (!fs.existsSync(mainGo)) {
        throw new ManifestError(`插件入口包不存在：${cmdPkg}`);
      }
      runCmd('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', binPath, cmdPkg], {
        cwd: repoDir,
        env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64' },
      });
    }

    fs.copyFileSync(manifestPath, path.join(pkgDir, 'plugin.json'));
    const wfSub = String(manifest.workflows_subdir ?? '').trim();
    if (wfSub) {
      const wfSrc = path.join(repoDir, ...wfSub.split('/'));
      if (fs.existsSync(wfSrc) && fs.statSync(wfSrc).isDirectory()) {
        const wfDst = path.join(pkgDir, ...wfSub.split('/'));
        fs.mkdirSync(wfDst, { recursive: true });
        for (const f of fs.readdirSync(wfSrc)) {
          if (f.endsWith('.json')) {
            fs.copyFileSync(path.join(wfSrc, f), path.join(wfDst, f));
          }
        }
      }
    }

    const checks = [];
    let probedManifest = null;
    if (!skipProbe && process.platform === 'win32') {
      const verOut = runCmd(binPath, ['--version'], { cwd: pkgDir }).trim();
      if (verOut !== `${pluginId} ${manifest.version}`) {
        throw new VerifyError(`--version 探测不匹配：期望 "${pluginId} ${manifest.version}"，实际 "${verOut}"`);
      }
      probedManifest = JSON.parse(runCmd(binPath, ['--manifest'], { cwd: pkgDir }));
      if (probedManifest.version !== manifest.version) {
        throw new VerifyError(`--manifest 版本（${probedManifest.version}）与 plugin.json（${manifest.version}）不一致`);
      }
      if (!String(probedManifest.name ?? '').trim()) {
        throw new VerifyError('--manifest 缺少 name');
      }
      checks.push({ name: 'binary-probe', ok: true, detail: verOut });
    } else {
      checks.push({ name: 'binary-probe', ok: true, detail: '已跳过' });
    }

    const resolvedOut = path.resolve(outDir);
    fs.mkdirSync(resolvedOut, { recursive: true });
    const zipName = `${pluginId}-v${manifest.version}-${PLATFORM}.zip`;
    const zipPath = path.join(resolvedOut, zipName);
    packZipDir(pkgDir, zipPath);

    const verified = verifyZipArchive(zipPath, ['plugin.json', manifest.executable]);
    for (const entry of verified.entries) {
      const top = entry.name.split('/')[0].toLowerCase();
      if (FORBIDDEN_TOP_SEGMENTS.has(top)) {
        throw new VerifyError(`压缩包包含禁止携带的保留目录：${entry.name}`);
      }
    }
    checks.push({ name: 'zip-contents', ok: true, detail: `${verified.entries.length} entries` });

    const zipFacts = artifactFacts(zipPath);
    const sumsPath = path.join(resolvedOut, CHECKSUMS_FILE_NAME);
    fs.writeFileSync(sumsPath, formatChecksums([zipFacts]), 'utf8');
    const sumsFacts = artifactFacts(sumsPath);

    return {
      manifest,
      probedManifest,
      zipFacts,
      sumsFacts,
      checks,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function buildCpPluginEntryTemplate(manifest, probedManifest = null) {
  return {
    id: '{{id}}',
    name: manifest.name || probedManifest?.name || manifest.id,
    description: manifest.description || probedManifest?.description || '',
    version: '{{version}}',
    tag: '{{tag}}',
    protocolVersion: Number(manifest.protocol_version),
    tags: Array.isArray(manifest.tags) ? manifest.tags : [],
    releaseUrl: '{{releaseUrl}}',
    updatedAt: '{{generatedAt}}',
    platforms: {
      [PLATFORM]: {
        fileName: '{{assets[0].fileName}}',
        url: '{{assets[0].downloadUrl}}',
        sha256: '{{assets[0].sha256}}',
        sizeBytes: '{{assets[0].sizeBytes}}',
        executable: manifest.executable,
      },
    },
    assets: '{{assets}}',
  };
}

export async function runCpPluginRelease(options, apiClient) {
  const repoDir = path.resolve(options.repoDir || '.');
  const releaseRepo = options.releaseRepo || resolveGitOriginRepo(repoDir);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `rw-cp-out-${options.id}-`));
  try {
    const packed = packAndVerifyCpPlugin({
      repoDir,
      pluginId: options.id,
      outDir,
      skipProbe: Boolean(options.skipProbe),
      prebuiltBinPath: options.prebuiltBinPath || '',
    });

    const entryTemplate = buildCpPluginEntryTemplate(packed.manifest, packed.probedManifest);
    const publishResult = await publishRelease(apiClient, {
      releaseRepo,
      id: packed.manifest.id,
      version: packed.manifest.version,
      tagTemplate: '{id}-v{version}',
      name: `${packed.manifest.name || packed.manifest.id} v${packed.manifest.version}`,
      body: packed.manifest.description || `Compute Pilot plugin ${packed.manifest.id} v${packed.manifest.version}`,
      assets: [packed.zipFacts.path, packed.sumsFacts.path],
      entryTemplate,
      dryRun: Boolean(options.dryRun),
      force: Boolean(options.force),
      index: options.noIndex
        ? { mode: 'none' }
        : {
            mode: 'aggregate-array',
            repo: options.indexRepo || DEFAULT_CP_INDEX_REPO,
            branch: options.indexBranch || DEFAULT_CP_INDEX_BRANCH,
            file: options.indexFile || DEFAULT_CP_INDEX_FILE,
            arrayField: 'plugins',
            idField: 'id',
            versionField: 'version',
            sortBy: 'id',
            timestampField: 'generatedAt',
            historyField: 'versions',
            requireExistingIndex: true,
          },
    });

    return {
      channel: 'cp-plugin',
      checks: packed.checks,
      ...publishResult,
    };
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}
