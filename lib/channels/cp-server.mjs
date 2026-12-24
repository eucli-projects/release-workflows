import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManifestError, PackageError, ValidationError } from '../core/errors.mjs';
import { publishRelease } from '../core/publisher.mjs';
import { parseSemverStrict, resolveGitOriginRepo } from '../core/semver.mjs';
import { sha256File } from '../core/sha256.mjs';

export const DEFAULT_CP_SERVER_ID = 'compute-pilotd';
export const DEFAULT_CP_SERVER_INDEX_BRANCH = 'main';
export const DEFAULT_CP_SERVER_INDEX_FILE = 'catalog.json';
const PLATFORM = 'windows-x86_64';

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

/**
 * Read strict 3-segment SemVer `ServerVersion` from `internal/protocol/types.go`.
 */
export function readCpServerVersion(repoDir) {
  const typesPath = path.join(repoDir, 'internal', 'protocol', 'types.go');
  if (!fs.existsSync(typesPath) || !fs.statSync(typesPath).isFile()) {
    throw new ManifestError(`缺少服务端版本定义文件：${typesPath}`);
  }
  const raw = fs.readFileSync(typesPath, 'utf8');
  const match = /ServerVersion\s*=\s*"([^"]+)"/.exec(raw);
  if (!match) {
    throw new ManifestError(`未能在 ${typesPath} 中解析 ServerVersion`);
  }
  const version = parseSemverStrict(match[1].trim());
  if (!version) {
    throw new ManifestError(`正式发布仅允许三段式 SemVer（x.y.z），当前为：${match[1].trim()}`);
  }
  return version;
}

/**
 * Build, probe, and checksum `compute-pilotd` + `compute-pilot` Windows binaries in `outDir`.
 */
export function packAndVerifyCpServer({
  repoDir,
  platform = PLATFORM,
  outDir,
  prebuiltDaemonPath = '',
  prebuiltCliPath = '',
  skipProbe = false,
}) {
  const version = readCpServerVersion(repoDir);
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });

  const daemonName = `compute-pilotd-${platform}.exe`;
  const cliName = `compute-pilot-${platform}.exe`;
  const daemonPath = path.join(resolvedOut, daemonName);
  const cliPath = path.join(resolvedOut, cliName);

  const usingPrebuilt = Boolean(prebuiltDaemonPath || prebuiltCliPath);
  if (prebuiltDaemonPath) {
    fs.copyFileSync(path.resolve(prebuiltDaemonPath), daemonPath);
  } else {
    runCmd(
      'go',
      ['build', '-trimpath', '-ldflags=-s -w', '-o', daemonPath, './cmd/compute-pilotd'],
      { cwd: repoDir, env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: 'amd64' } },
    );
  }

  if (prebuiltCliPath) {
    fs.copyFileSync(path.resolve(prebuiltCliPath), cliPath);
  } else {
    runCmd(
      'go',
      ['build', '-trimpath', '-ldflags=-s -w', '-o', cliPath, './cmd/compute-pilot'],
      { cwd: repoDir, env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: 'amd64' } },
    );
  }

  const minBytes = usingPrebuilt ? 1 : 100_000;
  for (const [label, binPath, probeArgs, expectedPrefix] of [
    ['daemon', daemonPath, ['--version'], `compute-pilotd ${version}`],
    ['cli', cliPath, ['version'], `compute-pilot ${version}`],
  ]) {
    if (!fs.existsSync(binPath) || !fs.statSync(binPath).isFile()) {
      throw new PackageError(`缺少 ${label} 编译产物：${binPath}`);
    }
    const stat = fs.statSync(binPath);
    if (stat.size < minBytes) {
      throw new PackageError(`${label} 二进制体积异常（${stat.size} 字节）：${binPath}`);
    }
    if (!skipProbe && process.platform === 'win32') {
      const output = runCmd(binPath, probeArgs, { cwd: resolvedOut, capture: true }).trim();
      if (!output.startsWith(expectedPrefix)) {
        throw new PackageError(
          `${label} 版本探测不匹配：got="${output}"，期望前缀 "${expectedPrefix}"`,
        );
      }
    }
  }

  const sumsLines = [
    `${sha256File(daemonPath)}  ${daemonName}`,
    `${sha256File(cliPath)}  ${cliName}`,
  ];
  const sumsPath = path.join(resolvedOut, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, `${sumsLines.join('\n')}\n`, 'utf8');

  return {
    id: DEFAULT_CP_SERVER_ID,
    version,
    platform,
    daemonPath,
    cliPath,
    sumsPath,
    assets: [daemonPath, cliPath, sumsPath],
  };
}

export async function runCpServerRelease(options, apiClient) {
  const repoDir = path.resolve(options.repoDir || '.');
  const releaseRepo = options.releaseRepo || resolveGitOriginRepo(repoDir);
  const indexRepo = options.indexRepo || releaseRepo;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cp-server-'));

  try {
    const packed = packAndVerifyCpServer({
      repoDir,
      outDir,
      prebuiltDaemonPath: options.prebuiltDaemonPath || '',
      prebuiltCliPath: options.prebuiltCliPath || '',
      skipProbe: Boolean(options.skipProbe),
    });

    const entryTemplate = {
      id: '{{id}}',
      name: 'Compute Pilot Server',
      version: '{{version}}',
      tag: '{{tag}}',
      description: 'Compute Pilot 领域无关微内核服务端（compute-pilotd）与独立薄客户端命令行（compute-pilot）',
      releaseUrl: '{{releaseUrl}}',
      updatedAt: '{{generatedAt}}',
      platforms: {
        [packed.platform]: {
          fileName: '{{assets[0].fileName}}',
          url: '{{assets[0].downloadUrl}}',
          sha256: '{{assets[0].sha256}}',
          sizeBytes: '{{assets[0].sizeBytes}}',
        },
      },
      assets: '{{assets}}',
    };

    const publishResult = await publishRelease(apiClient, {
      releaseRepo,
      id: packed.id,
      version: packed.version,
      tagTemplate: '{id}-v{version}',
      name: `Compute Pilot Server v${packed.version}`,
      body: `Compute Pilot standalone microkernel server & CLI v${packed.version}`,
      assets: packed.assets,
      entryTemplate,
      dryRun: Boolean(options.dryRun),
      force: Boolean(options.force),
      index: options.noIndex
        ? { mode: 'none' }
        : {
            mode: 'aggregate-array',
            repo: indexRepo,
            branch: options.indexBranch || DEFAULT_CP_SERVER_INDEX_BRANCH,
            file: options.indexFile || DEFAULT_CP_SERVER_INDEX_FILE,
            arrayField: 'releases',
            idField: 'id',
            versionField: 'version',
            sortBy: 'id',
            timestampField: 'generatedAt',
            historyField: 'versions',
            requireExistingIndex: true,
          },
    });

    return {
      channel: 'cp-server',
      ...publishResult,
    };
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}
