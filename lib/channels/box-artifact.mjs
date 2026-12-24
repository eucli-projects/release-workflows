import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManifestError, PackageError, ValidationError } from '../core/errors.mjs';
import { publishRelease } from '../core/publisher.mjs';
import { isSafeId, parseSemverStrict, resolveGitOriginRepo } from '../core/semver.mjs';
import { packZipDir, verifyZipArchive } from '../core/zip.mjs';

export const DEFAULT_BOX_INDEX_REPO = 'eucli-projects/eucli-box-series-release';
export const DEFAULT_BOX_INDEX_BRANCH = 'main';
export const DEFAULT_BOX_INDEX_FILE = 'release-catalog/index.json';
const PLATFORM = 'windows-x64';
const PLUGIN_STATIC_FILES = ['manifest.json', 'config.json', 'README.md', 'changelog.json'];
const PLUGIN_KIND_CONFIG = {
  plugin: { dirName: 'system-plugins', label: '系统插件', archivePrefix: 'plugin' },
  'provider-plugin': { dirName: 'provider-plugins', label: '供应商插件', archivePrefix: 'provider-plugin' },
};

function runCmd(command, args, { cwd, env, capture = false } = {}) {
  const res = spawnSync(command, args, {
    cwd,
    env: env || process.env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    windowsHide: true,
  });
  if (res.error) {
    throw new PackageError(`执行 ${command} 失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = capture ? [res.stdout, res.stderr].filter(Boolean).join('\n').trim() : '';
    throw new PackageError(
      `命令执行失败 (exit=${res.status})：${command} ${args.join(' ')}${detail ? `\n${detail}` : ''}`,
    );
  }
  return res.stdout || '';
}

function readJson(filePath, label) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new ManifestError(`缺少必需文件 ${label}：${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new ManifestError(`解析 ${label} 失败（${filePath}）：${err.message}`);
  }
}

export function formatChangelogReleaseNotes(changelogPath, version) {
  const doc = readJson(changelogPath, 'changelog.json');
  if (!Array.isArray(doc.entries) || doc.entries.length === 0) {
    throw new ManifestError(`changelog.json 缺少有效的 entries 数组：${changelogPath}`);
  }
  const entry = doc.entries.find((item) => String(item?.version ?? '').trim() === version);
  if (!entry) {
    throw new ManifestError(`changelog.json 缺少版本 ${version} 的变更记录`);
  }
  if (!Array.isArray(entry.changes) || entry.changes.length === 0) {
    throw new ManifestError(`changelog.json 版本 ${version} 缺少 changes 列表`);
  }
  const date = String(entry.date ?? '').trim();
  const header = date ? `## ${version} - ${date}` : `## ${version}`;
  const bullets = entry.changes.map((line) => {
    const trimmed = String(line ?? '').trim();
    if (!trimmed) {
      throw new ManifestError(`changelog.json 版本 ${version} 包含空白变更条目`);
    }
    return `- ${trimmed}`;
  });
  return `${header}\n\n${bullets.join('\n')}`;
}

export function readGitSourceState(repoDir, releaseRepo) {
  const commit = runCmd('git', ['rev-parse', 'HEAD'], { cwd: repoDir, capture: true }).trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new ValidationError(`无效的 Git HEAD 提交哈希：${commit}`);
  }
  const commitTimeRaw = runCmd('git', ['show', '-s', '--format=%cI', commit], {
    cwd: repoDir,
    capture: true,
  }).trim();
  const porcelain = runCmd('git', ['status', '--porcelain', '--untracked-files=normal'], {
    cwd: repoDir,
    capture: true,
  }).trim();
  return {
    repository: `https://github.com/${releaseRepo}`,
    commit,
    commitTime: new Date(commitTimeRaw).toISOString(),
    recorded: porcelain.length === 0,
  };
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isSymbolicLink()) {
      throw new PackageError(`发布包不允许包含符号链接：${srcPath}`);
    }
    if (entry.isDirectory()) copyDirRecursive(srcPath, dstPath);
    else if (entry.isFile()) fs.copyFileSync(srcPath, dstPath);
  }
}

function normalizeIndexCapabilities(rawCapabilities) {
  if (!Array.isArray(rawCapabilities)) return [];
  return rawCapabilities.map((item) => {
    const cap = {
      id: String(item?.id ?? '').trim(),
      access: String(item?.access ?? '').trim(),
      name: String(item?.name ?? '').trim(),
    };
    const description = String(item?.description ?? '').trim();
    if (description) cap.description = description;
    return cap;
  });
}

function buildToolDefinition(toolDef, version, binaryRelPath, commitTime) {
  const definition = structuredClone(toolDef);
  definition.version = version;
  definition.bodyDirectory = '.';
  delete definition.dataDirectory;
  delete definition.userConfig;
  delete definition.capabilityGrants;
  delete definition.promptDescriptionOverride;
  delete definition.compatibility;
  delete definition.status;
  delete definition.statusMessage;
  definition.binaries = [{ goos: 'windows', goarch: 'amd64', path: binaryRelPath }];
  if (!definition.createdAt) definition.createdAt = commitTime;
  definition.updatedAt = commitTime;
  return definition;
}

/**
 * Build the `eucli-box-series-release` v2 `IndexVersion` entry template.
 * CRITICAL: NEVER emits `dataVersion` on `IndexVersion` because `eucli-box`'s
 * `DecodeIndex` uses `DisallowUnknownFields()` and rejects it.
 */
export function buildBoxVersionEntryTemplate({ kind, manifest, gitState, releaseNotes }) {
  const entry = {
    version: '{{version}}',
    publishedAt: '{{generatedAt}}',
    sourceRevision: gitState.commit,
  };
  if (manifest.eucliBoxCompatibility) {
    entry.compatibility = {
      minimumVersion: String(manifest.eucliBoxCompatibility.minimumVersion).trim(),
      maximumVersionExclusive: String(manifest.eucliBoxCompatibility.maximumVersionExclusive).trim(),
    };
  }
  if (kind === 'tool') {
    entry.capabilities = normalizeIndexCapabilities(manifest.capabilities);
  }
  entry.releaseNotes = releaseNotes;
  entry.releaseUrl = '{{releaseUrl}}';
  entry.packages = [
    {
      platform: PLATFORM,
      releaseTag: '{{tag}}',
      fileName: '{{fileName}}',
      sizeBytes: '{{sizeBytes}}',
      sha256: '{{sha256}}',
      url: '{{downloadUrl}}',
    },
  ];
  return entry;
}

/**
 * Build, stage, pack, and verify one Box artifact (`kind`: `'tool'` | `'plugin'` | `'provider-plugin'`).
 */
export function packAndVerifyBoxArtifact({
  repoDir,
  kind,
  id,
  releaseRepo,
  indexRepo = DEFAULT_BOX_INDEX_REPO,
  gitState,
  outDir,
  prebuiltBinPath = '',
  prebuiltAnalyzerPath = '',
  providersDir = '',
}) {
  if (kind !== 'tool' && !Object.prototype.hasOwnProperty.call(PLUGIN_KIND_CONFIG, kind)) {
    throw new ValidationError(`kind 必须是 tool、plugin 或 provider-plugin，实际为：${kind}`);
  }
  if (!isSafeId(id) || id.startsWith('_')) {
    throw new ValidationError(`制品 id 不合法：${id}`);
  }

  const officialSource = `https://github.com/${indexRepo}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `rw-box-${kind}-${id}-`));
  const stagingDir = path.join(tmpDir, 'staging');
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    if (kind === 'tool') {
      const toolDir = path.join(repoDir, 'tools', id);
      const toolJsonPath = path.join(toolDir, 'tool.json');
      const readmePath = path.join(toolDir, 'README.md');
      const changelogPath = path.join(toolDir, 'changelog.json');
      const toolDef = readJson(toolJsonPath, `tools/${id}/tool.json`);
      if (!fs.existsSync(readmePath)) throw new ManifestError(`缺少 README.md：${readmePath}`);
      if (toolDef.id !== id) {
        throw new ManifestError(`tool.json id (${toolDef.id}) 与目标 id (${id}) 不一致`);
      }
      const version = parseSemverStrict(String(toolDef.version ?? ''));
      if (!version) {
        throw new ManifestError(`tool.json version 必须为严格三段式 SemVer：${toolDef.version}`);
      }
      const releaseNotes = formatChangelogReleaseNotes(changelogPath, version);

      const binaryRelPath = `binary/windows-amd64/${id}.exe`;
      const binaryAbsPath = path.join(stagingDir, ...binaryRelPath.split('/'));
      fs.mkdirSync(path.dirname(binaryAbsPath), { recursive: true });
      if (prebuiltBinPath) {
        fs.copyFileSync(prebuiltBinPath, binaryAbsPath);
      } else {
        runCmd('go', ['build', '-trimpath', '-o', binaryAbsPath, `./tools/${id}/cmd/${id}`], {
          cwd: repoDir,
          env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: 'amd64' },
        });
      }

      if (id === 'shell_command') {
        const stagedAnalyzer = path.join(stagingDir, 'analyzer', 'command-analyzer.exe');
        fs.mkdirSync(path.dirname(stagedAnalyzer), { recursive: true });
        if (prebuiltAnalyzerPath) {
          fs.copyFileSync(prebuiltAnalyzerPath, stagedAnalyzer);
        } else {
          const cargoTargetDir = path.join(tmpDir, 'cargo-target');
          const cargoToml = path.join(repoDir, 'tools', 'shell_command', 'analyzer', 'Cargo.toml');
          runCmd('cargo', ['build', '--release', '--manifest-path', cargoToml, '--target-dir', cargoTargetDir], {
            cwd: repoDir,
          });
          const built = path.join(cargoTargetDir, 'release', 'command-analyzer.exe');
          if (!fs.existsSync(built)) {
            throw new PackageError(`编译完成后缺少 command-analyzer.exe：${built}`);
          }
          fs.copyFileSync(built, stagedAnalyzer);
        }
      }

      fs.copyFileSync(toolJsonPath, path.join(stagingDir, 'tool.json'));
      fs.copyFileSync(readmePath, path.join(stagingDir, 'README.md'));
      fs.copyFileSync(changelogPath, path.join(stagingDir, 'changelog.json'));
      const configPath = path.join(toolDir, 'config.json');
      if (fs.existsSync(configPath) && fs.statSync(configPath).isFile()) {
        fs.copyFileSync(configPath, path.join(stagingDir, 'config.json'));
      }
      const repoProvidersDir = path.join(toolDir, 'providers');
      if (fs.existsSync(repoProvidersDir) && fs.statSync(repoProvidersDir).isDirectory()) {
        copyDirRecursive(repoProvidersDir, path.join(stagingDir, 'providers'));
      }
      if (providersDir) {
        const resolvedProvidersDir = path.resolve(providersDir);
        if (!fs.existsSync(resolvedProvidersDir) || !fs.statSync(resolvedProvidersDir).isDirectory()) {
          throw new PackageError(`指定的 --providers-dir 不存在或不是目录：${resolvedProvidersDir}`);
        }
        copyDirRecursive(resolvedProvidersDir, path.join(stagingDir, 'providers'));
      }

      // Fail-fast bundled-provider guard: every enabled bundled provider executable
      // declared in config.json MUST exist in stagingDir and inside the final ZIP.
      const bundledRequiredEntries = [];
      if (fs.existsSync(configPath) && fs.statSync(configPath).isFile()) {
        const toolConfig = readJson(configPath, `tools/${id}/config.json`);
        for (const provider of Array.isArray(toolConfig?.providers) ? toolConfig.providers : []) {
          if (provider?.mode !== 'bundled' || provider?.enabled === false) continue;
          const executables = Array.isArray(provider.executables) ? provider.executables : [];
          for (const exe of executables) {
            if (exe?.goos !== 'windows' || exe?.goarch !== 'amd64') continue;
            const relPath = String(exe?.path ?? '').trim().replace(/\\/g, '/');
            if (!relPath || relPath.startsWith('/') || relPath.split('/').includes('..')) {
              throw new ManifestError(`config.json 中 provider (${provider.id}) 的 executable 路径非法：${relPath}`);
            }
            const stagedAbs = path.join(stagingDir, ...relPath.split('/'));
            if (!fs.existsSync(stagedAbs) || !fs.statSync(stagedAbs).isFile() || fs.statSync(stagedAbs).size === 0) {
              throw new PackageError(
                `工具 ${id} 声明了必需的内置运行环境（${provider.id}: ${relPath}），但打包目录中缺失该文件。` +
                  `请先执行资产装配脚本并通过 --providers-dir 传入已准备好的 providers 目录。`,
              );
            }
            bundledRequiredEntries.push(relPath);
          }
        }
      }

      const definition = buildToolDefinition(toolDef, version, binaryRelPath, gitState.commitTime);
      fs.writeFileSync(
        path.join(stagingDir, 'definition.json'),
        `${JSON.stringify(definition, null, 2)}\n`,
        'utf8',
      );

      const productRecord = {
        schemaVersion: 1,
        artifact: { kind: 'tool', id },
        version,
        platform: PLATFORM,
        officialSource,
        ...(toolDef.eucliBoxCompatibility ? { eucliBoxCompatibility: toolDef.eucliBoxCompatibility } : {}),
        source: {
          repository: gitState.repository,
          commit: gitState.commit,
          recorded: gitState.recorded,
        },
        ...(toolDef.dataVersion ? { dataVersion: toolDef.dataVersion } : {}),
      };
      fs.writeFileSync(
        path.join(stagingDir, 'release-product.json'),
        `${JSON.stringify(productRecord, null, 2)}\n`,
        'utf8',
      );

      const archiveName = `tool-${id}_${version}_${PLATFORM}.zip`;
      const zipPath = path.join(path.resolve(outDir), archiveName);
      packZipDir(stagingDir, zipPath);

      const requiredEntries = [
        'tool.json',
        'definition.json',
        'README.md',
        'changelog.json',
        'release-product.json',
        binaryRelPath,
        ...(id === 'shell_command' ? ['analyzer/command-analyzer.exe'] : []),
        ...bundledRequiredEntries,
      ];
      const verified = verifyZipArchive(zipPath, requiredEntries);
      return {
        kind,
        id,
        version,
        manifest: toolDef,
        releaseNotes,
        archivePath: zipPath,
        archiveName,
        verified,
        productRecord,
      };
    }

    // kind === 'plugin' | 'provider-plugin'
    const kindCfg = PLUGIN_KIND_CONFIG[kind];
    const pluginDir = path.join(repoDir, kindCfg.dirName, id);
    const manifest = readJson(path.join(pluginDir, 'manifest.json'), `${kindCfg.dirName}/${id}/manifest.json`);
    if (manifest.id !== id) {
      throw new ManifestError(`manifest.json id (${manifest.id}) 与目标 id (${id}) 不一致`);
    }
    const version = parseSemverStrict(String(manifest.version ?? ''));
    if (!version) {
      throw new ManifestError(`manifest.json version 必须为严格三段式 SemVer：${manifest.version}`);
    }
    const compat = manifest.eucliBoxCompatibility;
    if (!compat || !String(compat.minimumVersion || '').trim() || !String(compat.maximumVersionExclusive || '').trim()) {
      throw new ManifestError('manifest.json 缺少有效的 eucliBoxCompatibility');
    }
    const releaseNotes = formatChangelogReleaseNotes(path.join(pluginDir, 'changelog.json'), version);

    const exeName = `${id}.exe`;
    const binPath = path.join(stagingDir, 'binary', exeName);
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    if (prebuiltBinPath) {
      fs.copyFileSync(prebuiltBinPath, binPath);
    } else {
      runCmd('go', ['build', '-trimpath', '-o', binPath, `./${kindCfg.dirName}/${id}/cmd/${id}`], {
        cwd: repoDir,
        env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: 'amd64' },
      });
    }

    for (const fileName of PLUGIN_STATIC_FILES) {
      const src = path.join(pluginDir, fileName);
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
        throw new ManifestError(`${kindCfg.label}缺少必需文件：${src}`);
      }
      fs.copyFileSync(src, path.join(stagingDir, fileName));
    }

    const productRecord = {
      schemaVersion: 1,
      artifact: { kind, id },
      version,
      platform: PLATFORM,
      officialSource,
      eucliBoxCompatibility: {
        minimumVersion: String(compat.minimumVersion).trim(),
        maximumVersionExclusive: String(compat.maximumVersionExclusive).trim(),
      },
      source: {
        repository: gitState.repository,
        commit: gitState.commit,
        recorded: gitState.recorded,
      },
    };
    fs.writeFileSync(
      path.join(stagingDir, 'release-product.json'),
      `${JSON.stringify(productRecord, null, 2)}\n`,
      'utf8',
    );

    const archiveName = `${kindCfg.archivePrefix}-${id}_${version}_${PLATFORM}.zip`;
    const zipPath = path.join(path.resolve(outDir), archiveName);
    packZipDir(stagingDir, zipPath);

    const requiredEntries = [...PLUGIN_STATIC_FILES, 'release-product.json', `binary/${exeName}`];
    const verified = verifyZipArchive(zipPath, requiredEntries);
    return {
      kind,
      id,
      version,
      manifest,
      releaseNotes,
      archivePath: zipPath,
      archiveName,
      verified,
      productRecord,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runBoxArtifactRelease(options, apiClient) {
  const repoDir = path.resolve(options.repoDir || '.');
  const releaseRepo = options.releaseRepo || resolveGitOriginRepo(repoDir);
  const indexRepo = options.indexRepo || DEFAULT_BOX_INDEX_REPO;
  const gitState = options.gitState || readGitSourceState(repoDir, releaseRepo);

  if (!options.dryRun && !gitState.recorded) {
    throw new ValidationError('正式发布要求 Git 工作区干净（无未提交更改）');
  }

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `rw-box-out-${options.id}-`));
  try {
    const packed = packAndVerifyBoxArtifact({
      repoDir,
      kind: options.kind,
      id: options.id,
      releaseRepo,
      indexRepo,
      gitState,
      outDir,
      prebuiltBinPath: options.prebuiltBinPath || '',
      prebuiltAnalyzerPath: options.prebuiltAnalyzerPath || '',
      providersDir: options.providersDir || '',
    });

    const entryTemplate = buildBoxVersionEntryTemplate({
      kind: packed.kind,
      manifest: packed.manifest,
      gitState,
      releaseNotes: packed.releaseNotes,
    });

    const publishResult = await publishRelease(apiClient, {
      releaseRepo,
      id: packed.id,
      version: packed.version,
      tagTemplate: '{id}/v{version}',
      name: `${packed.id} v${packed.version}`,
      body: packed.releaseNotes,
      assets: [packed.archivePath],
      entryTemplate,
      itemMetaTemplate: {
        kind: packed.kind,
        id: '{{id}}',
        sourceRepository: '{{releaseRepoUrl}}',
      },
      dryRun: Boolean(options.dryRun),
      force: Boolean(options.force),
      index: options.noIndex
        ? { mode: 'none' }
        : {
            mode: 'aggregate-history',
            repo: indexRepo,
            branch: options.indexBranch || DEFAULT_BOX_INDEX_BRANCH,
            file: options.indexFile || DEFAULT_BOX_INDEX_FILE,
            arrayField: 'artifacts',
            scopeFields: { kind: packed.kind },
            idField: 'id',
            versionsField: 'versions',
            versionField: 'version',
            timestampField: 'updatedAt',
            requireExistingIndex: true,
          },
    });

    return {
      channel: 'box-artifact',
      kind: packed.kind,
      entryCount: packed.verified.entries.length,
      ...publishResult,
    };
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}
