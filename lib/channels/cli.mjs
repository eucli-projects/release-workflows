import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManifestError, PackageError, ValidationError, VerifyError } from '../core/errors.mjs';
import { publishRelease } from '../core/publisher.mjs';
import {
  containsVersionToken,
  isSafeId,
  normalizeRelativePath,
  normalizeSingleFilename,
  readVersionSource,
  resolveGitOriginRepo,
} from '../core/semver.mjs';
import {
  CHECKSUMS_FILE_NAME,
  artifactFacts,
  formatChecksums,
  sha256File,
  verifyChecksumsFile,
} from '../core/sha256.mjs';
import { packTarGzDir, unpackTarGzSafe } from '../core/tar.mjs';
import { packZipDir, unpackZipSafe } from '../core/zip.mjs';

export const MANIFEST_FILE_NAME = 'eucli-cli.json';
export const PROTOCOL_SUBDIR_NAME = '.eucli-cli-release';
export const DEFAULT_CLI_INDEX_REPO = 'eucli-projects/eucli-cli-release';
export const DEFAULT_CLI_INDEX_BRANCH = 'main';
export const DEFAULT_CLI_INDEX_FILE = 'catalog.json';

export const TARGET_PLATFORMS = ['windows-x86_64', 'linux-x86_64', 'linux-aarch64'];

const MANIFEST_ALLOWED_KEYS = new Set([
  'id',
  'name',
  'description',
  'versionSource',
  'package',
  'verify',
  'build',
]);
const PACKAGE_ALLOWED_KEYS = new Set(['windowsExecutable', 'linuxExecutable', 'include']);
const VERIFY_ALLOWED_KEYS = new Set(['versionArgs', 'skipVersionProbe']);
const BUILD_ALLOWED_KEYS = new Set(['action', 'cleanupAction']);

export function parsePlatformName(raw) {
  switch (String(raw || '').trim().toLowerCase()) {
    case 'windows-x86_64':
    case 'windows-x64':
      return 'windows-x86_64';
    case 'linux-x86_64':
    case 'linux-x64':
    case 'linux-amd64':
      return 'linux-x86_64';
    case 'linux-aarch64':
    case 'linux-arm64':
      return 'linux-aarch64';
    default:
      throw new ValidationError(
        `不支持的目标平台：${raw}（支持：windows-x86_64、linux-x86_64、linux-aarch64）`,
      );
  }
}

export function isWindowsPlatform(platform) {
  return platform === 'windows-x86_64';
}

export function hostPlatform() {
  if (process.platform === 'win32' && process.arch === 'x64') return 'windows-x86_64';
  if (process.platform === 'linux' && process.arch === 'x64') return 'linux-x86_64';
  if (process.platform === 'linux' && process.arch === 'arm64') return 'linux-aarch64';
  return null;
}

export function platformArchiveName(platform, id, version) {
  return isWindowsPlatform(platform)
    ? `${id}-v${version}-${platform}.zip`
    : `${id}-v${version}-${platform}.tar.gz`;
}

export function standaloneExecutableName(platform, internalExeName) {
  return isWindowsPlatform(platform) ? internalExeName : `${internalExeName}-${platform}`;
}

function rejectUnknownKeys(obj, allowed, scope) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ManifestError(`${scope} 包含不支持的字段：${key}`);
    }
  }
}

function expectNonEmptyString(val, field) {
  if (typeof val !== 'string') {
    throw new ManifestError(`${field} 必须是字符串`);
  }
  const trimmed = val.trim();
  if (!trimmed) {
    throw new ManifestError(`${field} 不能为空`);
  }
  return trimmed;
}

export function locateCliManifest(repoDir, manifestOverride = '') {
  if (manifestOverride && manifestOverride.trim()) {
    const resolved = path.isAbsolute(manifestOverride)
      ? manifestOverride
      : path.join(repoDir, manifestOverride);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new ManifestError(`找不到指定的 CLI 清单：${resolved}`);
    }
    return resolved;
  }
  const nested = path.join(repoDir, PROTOCOL_SUBDIR_NAME, MANIFEST_FILE_NAME);
  if (fs.existsSync(nested) && fs.statSync(nested).isFile()) return nested;
  const root = path.join(repoDir, MANIFEST_FILE_NAME);
  if (fs.existsSync(root) && fs.statSync(root).isFile()) return root;
  throw new ManifestError(
    `在目录 ${repoDir} 下找不到 CLI 清单（期望 ${PROTOCOL_SUBDIR_NAME}/${MANIFEST_FILE_NAME} 或 ${MANIFEST_FILE_NAME}）`,
  );
}

export function parseCliManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ManifestError('CLI 清单必须是 JSON 对象');
  }
  rejectUnknownKeys(raw, MANIFEST_ALLOWED_KEYS, 'CLI 清单');

  if (raw.id === undefined) throw new ManifestError('CLI 清单缺少必填字段：id');
  const id = expectNonEmptyString(raw.id, 'id');
  if (!isSafeId(id)) {
    throw new ManifestError(`CLI 清单 id 不合法（只允许字母、数字、_ 和 -）：${id}`);
  }
  const name = raw.name == null ? id : expectNonEmptyString(raw.name, 'name');
  if (raw.description === undefined) throw new ManifestError('CLI 清单缺少必填字段：description');
  const description = expectNonEmptyString(raw.description, 'description');
  if (raw.versionSource === undefined) {
    throw new ManifestError('CLI 清单缺少必填字段：versionSource');
  }
  const versionSource = normalizeRelativePath(
    expectNonEmptyString(raw.versionSource, 'versionSource'),
    'versionSource',
  );

  const pkg = raw.package;
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new ManifestError('CLI 清单缺少合法的 package 对象');
  }
  rejectUnknownKeys(pkg, PACKAGE_ALLOWED_KEYS, 'package');

  let windowsExecutable = null;
  if (pkg.windowsExecutable != null) {
    const exe = normalizeSingleFilename(
      expectNonEmptyString(pkg.windowsExecutable, 'package.windowsExecutable'),
      'package.windowsExecutable',
    );
    if (!exe.toLowerCase().endsWith('.exe')) {
      throw new ManifestError(`package.windowsExecutable 必须以 .exe 结尾：${exe}`);
    }
    windowsExecutable = exe;
  }

  let linuxExecutable = null;
  if (pkg.linuxExecutable != null) {
    const exe = normalizeSingleFilename(
      expectNonEmptyString(pkg.linuxExecutable, 'package.linuxExecutable'),
      'package.linuxExecutable',
    );
    if (exe.toLowerCase().endsWith('.exe')) {
      throw new ManifestError(`package.linuxExecutable 不允许以 .exe 结尾：${exe}`);
    }
    linuxExecutable = exe;
  }

  if (!windowsExecutable && !linuxExecutable) {
    throw new ManifestError('package 至少需要声明 windowsExecutable 或 linuxExecutable 之一');
  }

  const include = [];
  if (pkg.include != null) {
    if (!Array.isArray(pkg.include)) {
      throw new ManifestError('package.include 必须是字符串数组');
    }
    const seen = new Set();
    for (let i = 0; i < pkg.include.length; i++) {
      const field = `package.include[${i}]`;
      const norm = normalizeRelativePath(expectNonEmptyString(pkg.include[i], field), field);
      const lower = norm.toLowerCase();
      if (windowsExecutable && lower === windowsExecutable.toLowerCase()) {
        throw new ManifestError(`${field} 与 package.windowsExecutable 冲突：${norm}`);
      }
      if (linuxExecutable && lower === linuxExecutable.toLowerCase()) {
        throw new ManifestError(`${field} 与 package.linuxExecutable 冲突：${norm}`);
      }
      if (seen.has(lower)) {
        throw new ManifestError(`package.include 包含重复路径：${norm}`);
      }
      seen.add(lower);
      include.push(norm);
    }
  }

  let versionArgs = ['--version'];
  let skipVersionProbe = false;
  if (raw.verify != null) {
    if (typeof raw.verify !== 'object' || Array.isArray(raw.verify)) {
      throw new ManifestError('verify 必须是对象');
    }
    rejectUnknownKeys(raw.verify, VERIFY_ALLOWED_KEYS, 'verify');
    if (raw.verify.skipVersionProbe != null) {
      if (typeof raw.verify.skipVersionProbe !== 'boolean') {
        throw new ManifestError('verify.skipVersionProbe 必须是布尔值');
      }
      skipVersionProbe = raw.verify.skipVersionProbe;
    }
    if (raw.verify.versionArgs != null) {
      if (!Array.isArray(raw.verify.versionArgs) || raw.verify.versionArgs.length === 0) {
        throw new ManifestError('verify.versionArgs 必须是非空字符串数组');
      }
      versionArgs = raw.verify.versionArgs.map((arg, idx) => {
        if (typeof arg !== 'string' || !arg.trim()) {
          throw new ManifestError(`verify.versionArgs[${idx}] 必须是非空字符串`);
        }
        return arg;
      });
    }
  }

  let buildAction = null;
  let cleanupAction = null;
  if (raw.build != null) {
    if (typeof raw.build !== 'object' || Array.isArray(raw.build)) {
      throw new ManifestError('build 必须是对象');
    }
    rejectUnknownKeys(raw.build, BUILD_ALLOWED_KEYS, 'build');
    if (raw.build.action != null) {
      buildAction = expectNonEmptyString(raw.build.action, 'build.action');
    }
    if (raw.build.cleanupAction != null) {
      if (typeof raw.build.cleanupAction !== 'string') {
        throw new ManifestError('build.cleanupAction 必须是字符串');
      }
      cleanupAction = raw.build.cleanupAction.trim();
    }
  }

  return {
    id,
    name,
    description,
    versionSource,
    windowsExecutable,
    linuxExecutable,
    include,
    versionArgs,
    skipVersionProbe,
    buildAction,
    cleanupAction,
  };
}

export function loadCliManifest(repoDir, manifestOverride = '') {
  const manifestPath = locateCliManifest(repoDir, manifestOverride);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new ManifestError(`解析 CLI 清单失败（${manifestPath}）：${err.message}`);
  }
  return { manifestPath, facts: parseCliManifest(parsed) };
}

export function executableForPlatform(facts, platform) {
  const exe = isWindowsPlatform(platform) ? facts.windowsExecutable : facts.linuxExecutable;
  if (!exe) {
    throw new ManifestError(
      `CLI 清单未声明平台 ${platform} 对应的可执行文件（${isWindowsPlatform(platform) ? 'windowsExecutable' : 'linuxExecutable'}）`,
    );
  }
  return exe;
}

/**
 * Discover platform inputs from a downloaded artifacts directory containing
 * subdirectories named `cli-<platform>` or `<platform>`.
 */
export function discoverPlatformInputsFromDir(artifactsDir) {
  if (!fs.existsSync(artifactsDir) || !fs.statSync(artifactsDir).isDirectory()) {
    throw new ValidationError(`产物目录不存在或不是目录：${artifactsDir}`);
  }
  const found = [];
  for (const entry of fs.readdirSync(artifactsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const rawPlat = entry.name.startsWith('cli-') ? entry.name.slice(4) : entry.name;
    let platform;
    try {
      platform = parsePlatformName(rawPlat);
    } catch {
      continue;
    }
    const subDir = path.join(artifactsDir, entry.name);
    const files = fs
      .readdirSync(subDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => path.join(subDir, e.name));
    if (files.length === 0) {
      throw new PackageError(`平台产物目录 ${entry.name} 中没有可用文件`);
    }
    if (files.length > 1) {
      throw new PackageError(`平台产物目录 ${entry.name} 包含多个文件，无法唯一确定可执行体：${files.map((f) => path.basename(f)).join(', ')}`);
    }
    found.push({ platform, inputPath: files[0] });
  }
  if (found.length === 0) {
    throw new PackageError(`在目录 ${artifactsDir} 中找不到任何平台产物子目录（cli-windows-x86_64 / cli-linux-x86_64 / cli-linux-aarch64）`);
  }
  return found;
}

function findExecutableInDir(rootDir, expectedExeName) {
  const direct = path.join(rootDir, expectedExeName);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  const targetLower = expectedExeName.toLowerCase();
  const matches = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.toLowerCase() === targetLower) matches.push(full);
    }
  }
  walk(rootDir);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    throw new PackageError(`输入压缩包中找不到可执行文件：${expectedExeName}`);
  }
  throw new PackageError(`输入压缩包中存在 ${matches.length} 个同名可执行文件：${expectedExeName}`);
}

function extractExecutableFromInput(inputPath, expectedExeName, tempRoot) {
  const lower = path.basename(inputPath).toLowerCase();
  if (lower.endsWith('.zip')) {
    const unpackDir = path.join(tempRoot, 'unpacked');
    unpackZipSafe(inputPath, unpackDir);
    return findExecutableInDir(unpackDir, expectedExeName);
  }
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    const unpackDir = path.join(tempRoot, 'unpacked');
    unpackTarGzSafe(inputPath, unpackDir);
    return findExecutableInDir(unpackDir, expectedExeName);
  }
  return inputPath;
}

/**
 * Package one or more target platforms into a standardized CLI release bundle directory.
 */
export function packCliBundle(repoDir, facts, platformInputs, outDir) {
  if (!Array.isArray(platformInputs) || platformInputs.length === 0) {
    throw new ValidationError('至少需要提供一个平台的输入产物');
  }
  const byPlatform = new Map();
  for (const item of platformInputs) {
    const platform = parsePlatformName(item.platform);
    if (byPlatform.has(platform)) {
      throw new ValidationError(`重复指定了目标平台：${platform}`);
    }
    byPlatform.set(platform, path.resolve(item.inputPath));
  }

  const version = readVersionSource(repoDir, facts.versionSource);
  const resolvedOutDir = path.resolve(outDir);
  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const packedPlatforms = [];
  for (const platform of TARGET_PLATFORMS) {
    const inputPath = byPlatform.get(platform);
    if (!inputPath) continue;

    const internalExeName = executableForPlatform(facts, platform);
    let stat;
    try {
      stat = fs.statSync(inputPath);
    } catch {
      throw new PackageError(`目标平台 ${platform} 的输入产物不存在：${inputPath}`);
    }
    if (!stat.isFile() || stat.size === 0) {
      throw new PackageError(`目标平台 ${platform} 的输入产物必须是非空文件：${inputPath}`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `rw-cli-pack-${platform}-`));
    try {
      const sourceExe = extractExecutableFromInput(inputPath, internalExeName, tmpDir);
      const stageDir = path.join(tmpDir, 'stage');
      fs.mkdirSync(stageDir, { recursive: true });

      const stagedExe = path.join(stageDir, internalExeName);
      fs.copyFileSync(sourceExe, stagedExe);
      if (!isWindowsPlatform(platform) && process.platform !== 'win32') {
        fs.chmodSync(stagedExe, 0o755);
      }

      for (const includeRel of facts.include) {
        const src = path.join(repoDir, ...includeRel.split('/'));
        if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
          throw new PackageError(`package.include 指定的文件不存在或不是普通文件：${includeRel}`);
        }
        const dst = path.join(stageDir, ...includeRel.split('/'));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }

      const standaloneName = standaloneExecutableName(platform, internalExeName);
      const exeOutPath = path.join(resolvedOutDir, standaloneName);
      fs.copyFileSync(sourceExe, exeOutPath);
      if (!isWindowsPlatform(platform) && process.platform !== 'win32') {
        fs.chmodSync(exeOutPath, 0o755);
      }

      const archiveName = platformArchiveName(platform, facts.id, version);
      const archiveOutPath = path.join(resolvedOutDir, archiveName);
      if (isWindowsPlatform(platform)) {
        packZipDir(stageDir, archiveOutPath);
      } else {
        packTarGzDir(stageDir, archiveOutPath, { executableRel: internalExeName });
      }

      packedPlatforms.push({
        platform,
        archive: artifactFacts(archiveOutPath),
        executable: artifactFacts(exeOutPath),
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const checksumTargets = packedPlatforms.flatMap((p) => [p.archive, p.executable]);
  const checksumsPath = path.join(resolvedOutDir, CHECKSUMS_FILE_NAME);
  fs.writeFileSync(checksumsPath, formatChecksums(checksumTargets), 'utf8');
  const checksums = artifactFacts(checksumsPath);

  const orderedAssetPaths = [...checksumTargets.map((a) => a.path), checksums.path];
  return {
    id: facts.id,
    version,
    bundleDir: resolvedOutDir,
    platforms: packedPlatforms,
    checksums,
    orderedAssetPaths,
  };
}

function probeExecutableVersion(exePath, versionArgs, expectedVersion) {
  const res = spawnSync(exePath, versionArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (res.error) {
    throw new VerifyError(`执行版本探测失败（${exePath} ${versionArgs.join(' ')}）：${res.error.message}`);
  }
  const stdout = String(res.stdout || '').trim();
  const stderr = String(res.stderr || '').trim();
  if (res.status !== 0) {
    throw new VerifyError(
      `可执行文件版本探测退出码非 0（${res.status}）；stdout: ${stdout}；stderr: ${stderr}`,
    );
  }
  const combined = [stdout, stderr].filter(Boolean).join('\n');
  if (!containsVersionToken(combined, expectedVersion)) {
    throw new VerifyError(
      `可执行文件输出版本号与清单声明不一致：期望 ${expectedVersion}，实际输出：${JSON.stringify(combined)}`,
    );
  }
  return combined.split(/\r?\n/)[0].trim() || expectedVersion;
}

/**
 * Offline verification of a packaged CLI bundle.
 */
export function verifyCliBundle(repoDir, facts, bundleDir, { skipVersionProbe = false } = {}) {
  const version = readVersionSource(repoDir, facts.versionSource);
  const resolvedDir = path.resolve(bundleDir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new VerifyError(`CLI 产物目录不存在或不是目录：${resolvedDir}`);
  }

  const checks = [];
  const platforms = [];

  for (const platform of TARGET_PLATFORMS) {
    const declaredExe = isWindowsPlatform(platform) ? facts.windowsExecutable : facts.linuxExecutable;
    const archiveName = platformArchiveName(platform, facts.id, version);
    const archivePath = path.join(resolvedDir, archiveName);
    const archiveExists = fs.existsSync(archivePath);

    if (!declaredExe) {
      if (archiveExists) {
        throw new VerifyError(`产物目录包含 ${archiveName}，但 CLI 清单未声明该平台可执行文件`);
      }
      continue;
    }

    const standaloneName = standaloneExecutableName(platform, declaredExe);
    const exePath = path.join(resolvedDir, standaloneName);
    const exeExists = fs.existsSync(exePath);
    if (!archiveExists && !exeExists) continue;

    let archive;
    let executable;
    try {
      archive = artifactFacts(archivePath);
    } catch (err) {
      throw new VerifyError(`缺少或无效的标准压缩包（${archiveName}）：${err.message}`);
    }
    try {
      executable = artifactFacts(exePath);
    } catch (err) {
      throw new VerifyError(`缺少或无效的独立可执行文件（${standaloneName}）：${err.message}`);
    }
    platforms.push({ platform, archive, executable });
  }

  if (platforms.length === 0) {
    throw new VerifyError(`产物目录中找不到任何已声明平台的有效打包产物：${resolvedDir}`);
  }

  let checksums;
  try {
    checksums = artifactFacts(path.join(resolvedDir, CHECKSUMS_FILE_NAME));
  } catch (err) {
    throw new VerifyError(`缺少或无效的校验清单（${CHECKSUMS_FILE_NAME}）：${err.message}`);
  }

  checks.push({
    name: 'bundle-files',
    ok: true,
    detail: [...platforms.flatMap((p) => [p.archive.fileName, p.executable.fileName]), checksums.fileName].join(', '),
  });

  // 2. archive-contents
  const archiveSummaries = [];
  for (const item of platforms) {
    const internalExeName = executableForPlatform(facts, item.platform);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cli-verify-'));
    try {
      let tarModes = null;
      if (isWindowsPlatform(item.platform)) {
        unpackZipSafe(item.archive.path, tmp);
      } else {
        tarModes = unpackTarGzSafe(item.archive.path, tmp);
      }
      const packedExe = path.join(tmp, internalExeName);
      if (!fs.existsSync(packedExe) || !fs.statSync(packedExe).isFile()) {
        throw new VerifyError(`压缩包 ${item.archive.fileName} 根目录缺少可执行文件：${internalExeName}`);
      }
      if (tarModes) {
        const mode = tarModes.get(internalExeName) ?? 0;
        if ((mode & 0o111) === 0) {
          throw new VerifyError(
            `压缩包 ${item.archive.fileName} 内的 ${internalExeName} 缺少 Unix 可执行权限位（mode=${mode.toString(8)}）`,
          );
        }
      }
      const packedExeSha = sha256File(packedExe);
      if (packedExeSha !== item.executable.sha256) {
        throw new VerifyError(
          `压缩包内的 ${internalExeName} 与独立可执行文件 ${item.executable.fileName} 内容不一致`,
        );
      }

      for (const includeRel of facts.include) {
        const packedFile = path.join(tmp, ...includeRel.split('/'));
        if (!fs.existsSync(packedFile) || !fs.statSync(packedFile).isFile()) {
          throw new VerifyError(`压缩包 ${item.archive.fileName} 缺少清单声明的附加文件：${includeRel}`);
        }
        const sourceFile = path.join(repoDir, ...includeRel.split('/'));
        if (!fs.existsSync(sourceFile) || !fs.statSync(sourceFile).isFile()) {
          throw new VerifyError(`源码仓库缺少清单声明的附加文件：${includeRel}`);
        }
        if (sha256File(packedFile) !== sha256File(sourceFile)) {
          throw new VerifyError(`压缩包 ${item.archive.fileName} 内的附加文件与源码不一致：${includeRel}`);
        }
      }
      archiveSummaries.push(`${item.platform}:${internalExeName}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  checks.push({
    name: 'archive-contents',
    ok: true,
    detail: archiveSummaries.join(', '),
  });

  // 3. checksums
  const expectedArtifacts = platforms.flatMap((p) => [p.archive, p.executable]);
  verifyChecksumsFile(checksums.path, expectedArtifacts);
  checks.push({ name: 'checksums', ok: true, detail: CHECKSUMS_FILE_NAME });

  // 4. executable-version
  let versionDetail;
  if (facts.skipVersionProbe || skipVersionProbe) {
    versionDetail = '已跳过';
  } else {
    const host = hostPlatform();
    const parts = [];
    for (const item of platforms) {
      if (host && host === item.platform) {
        const preview = probeExecutableVersion(item.executable.path, facts.versionArgs, version);
        parts.push(`${item.platform}: ${preview}`);
      } else {
        parts.push(`跳过非本机平台（${item.platform}）`);
      }
    }
    versionDetail = parts.join('; ');
  }
  checks.push({ name: 'executable-version', ok: true, detail: versionDetail });

  return {
    id: facts.id,
    version,
    bundleDir: resolvedDir,
    platforms,
    checksums,
    checks,
    orderedAssetPaths: [...expectedArtifacts.map((a) => a.path), checksums.path],
  };
}

export function buildCliEntryTemplates(facts) {
  return {
    entryTemplate: {
      id: '{{id}}',
      name: `${facts.name} v{{version}}`,
      version: '{{version}}',
      tag: '{{tag}}',
      description: facts.description,
      updatedAt: '{{generatedAt}}',
      assets: '{{assets}}',
    },
    historyEntryTemplate: {
      version: '{{version}}',
      tag: '{{tag}}',
      updatedAt: '{{generatedAt}}',
      assets: '{{assets}}',
    },
  };
}

/**
 * Full CLI channel pipeline: load manifest -> pack -> verify -> publish.
 */
export async function runCliRelease(options, apiClient) {
  const repoDir = path.resolve(options.repoDir || '.');
  const { manifestPath, facts } = loadCliManifest(repoDir, options.manifestPath || '');
  const releaseRepo = options.releaseRepo || resolveGitOriginRepo(repoDir);
  const platformInputs = options.platforms?.length
    ? options.platforms
    : discoverPlatformInputsFromDir(path.resolve(options.artifactsDir));

  const tempBundle = fs.mkdtempSync(path.join(os.tmpdir(), `rw-cli-bundle-${facts.id}-`));
  try {
    packCliBundle(repoDir, facts, platformInputs, tempBundle);
    const verified = verifyCliBundle(repoDir, facts, tempBundle, {
      skipVersionProbe: Boolean(options.skipVersionProbe),
    });
    const { entryTemplate, historyEntryTemplate } = buildCliEntryTemplates(facts);

    const publishResult = await publishRelease(apiClient, {
      releaseRepo,
      id: facts.id,
      version: verified.version,
      tagTemplate: '{id}-v{version}',
      name: `${facts.name} v${verified.version}`,
      body: facts.description,
      assets: verified.orderedAssetPaths,
      entryTemplate,
      historyEntryTemplate,
      dryRun: Boolean(options.dryRun),
      force: Boolean(options.force),
      index: options.noIndex
        ? { mode: 'none' }
        : {
            mode: 'aggregate-array',
            repo: options.indexRepo || DEFAULT_CLI_INDEX_REPO,
            branch: options.indexBranch || DEFAULT_CLI_INDEX_BRANCH,
            file: options.indexFile || DEFAULT_CLI_INDEX_FILE,
            arrayField: 'tools',
            idField: 'id',
            versionField: 'version',
            sortBy: 'id',
            timestampField: 'generatedAt',
            historyField: 'versions',
            requireExistingIndex: true,
          },
    });

    return {
      channel: 'cli',
      manifestPath,
      checks: verified.checks,
      platforms: verified.platforms.map((p) => p.platform),
      ...publishResult,
    };
  } finally {
    fs.rmSync(tempBundle, { recursive: true, force: true });
  }
}
