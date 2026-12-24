import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManifestError, PackageError, ValidationError, VerifyError } from '../core/errors.mjs';
import { publishRelease } from '../core/publisher.mjs';
import {
  isSafeId,
  normalizeRelativePath,
  readVersionSource,
  resolveGitOriginRepo,
} from '../core/semver.mjs';
import { artifactFacts } from '../core/sha256.mjs';
import { packZipDir, unpackZipSafe } from '../core/zip.mjs';

export const FW_MANIFEST_FILE_NAME = 'fw-app.json';
export const DEFAULT_FW_INDEX_REPO = 'eucli-projects/fast-window-plugins-download';
export const DEFAULT_FW_INDEX_BRANCH = 'main';
export const DEFAULT_FW_INDEX_FILE = 'catalog.json';

const CATALOG_ICON_MAX_DATA_URL_LEN = 200_000;
const COMMAND_TITLE_MAX_LENGTH = 80;
const RESERVED_DATA_DIR_NAME = 'data';

const MANIFEST_ALLOWED_KEYS = new Set([
  'type',
  'id',
  'name',
  'description',
  'versionSource',
  'package',
  'service',
  'commands',
  'reservedNameExemptions',
]);
const PACKAGE_ALLOWED_KEYS = new Set(['windowsExecutable', 'icon']);
const COMMAND_ALLOWED_KEYS = new Set(['id', 'title']);
const SERVICE_ALLOWED_KEYS = new Set(['start', 'ready', 'stop']);
const SERVICE_START_ALLOWED_KEYS = new Set(['args', 'environment']);
const SERVICE_READY_ALLOWED_KEYS = new Set(['type', 'match', 'timeoutSeconds']);
const SERVICE_STOP_ALLOWED_KEYS = new Set(['type']);

function assertKnownKeys(obj, field, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ManifestError(`清单 ${field} 含不支持的字段：${key}`);
    }
  }
}

function scalarTrimmed(val) {
  if (val == null) return '';
  return String(val).trim();
}

function requiredText(val, field) {
  const text = typeof val === 'string' ? val.trim() : '';
  if (!text) throw new ManifestError(`清单 ${field} 不能为空`);
  return text;
}

export function storeIconPackagePath(iconRel) {
  const normalized = iconRel.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = normalized.split('/').pop();
  return `assets/${base}`;
}

export function locateFwProtocolDir(appDir) {
  const nested = path.join(appDir, '.fast-window-dev-protocol');
  if (fs.existsSync(path.join(nested, FW_MANIFEST_FILE_NAME))) {
    return nested;
  }
  return appDir;
}

export function parseFwManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ManifestError('清单 顶层 必须是对象');
  }
  assertKnownKeys(raw, '顶层', MANIFEST_ALLOWED_KEYS);

  const appType = scalarTrimmed(raw.type);
  if (appType !== 'desktop-app' && appType !== 'service-app') {
    throw new ManifestError(`清单 type 必须为 desktop-app 或 service-app：${appType || '(empty)'}`);
  }

  const id = scalarTrimmed(raw.id);
  if (!isSafeId(id)) {
    throw new ManifestError(`清单 id 不合法：${id}`);
  }

  if (!raw.package || typeof raw.package !== 'object' || Array.isArray(raw.package)) {
    throw new ManifestError('清单 package 必须是对象');
  }
  assertKnownKeys(raw.package, 'package', PACKAGE_ALLOWED_KEYS);

  const name = requiredText(raw.name, 'name');
  const description = requiredText(raw.description, 'description');
  const versionSource = normalizeRelativePath(scalarTrimmed(raw.versionSource), 'versionSource');

  const executable = normalizeRelativePath(
    scalarTrimmed(raw.package.windowsExecutable),
    'package.windowsExecutable',
  );
  if (!executable.toLowerCase().endsWith('.exe')) {
    throw new ManifestError(`清单 package.windowsExecutable 必须指向 .exe：${executable}`);
  }

  const icon = normalizeRelativePath(scalarTrimmed(raw.package.icon), 'package.icon');
  const iconExt = path.extname(icon).toLowerCase();
  if (iconExt !== '.png' && iconExt !== '.svg') {
    throw new ManifestError('清单 package.icon 只支持 .png 或 .svg 图标');
  }

  let service = null;
  if (appType === 'desktop-app') {
    if (raw.service !== undefined) {
      throw new ManifestError('清单 type 为 desktop-app 时不允许携带 service 段');
    }
  } else {
    if (!raw.service || typeof raw.service !== 'object' || Array.isArray(raw.service)) {
      throw new ManifestError('清单 type 为 service-app 时必须提供合法的 service 对象');
    }
    assertKnownKeys(raw.service, 'service', SERVICE_ALLOWED_KEYS);
    validateServiceStart(raw.service.start);
    validateServiceReady(raw.service.ready);
    validateServiceStop(raw.service.stop);
    service = structuredClone(raw.service);
  }

  const commands = parseCommands(raw.commands);
  const reservedNameExemptions = parseReservedNameExemptions(raw.reservedNameExemptions);

  return {
    appType,
    id,
    name,
    description,
    versionSource,
    executable,
    icon,
    service,
    commands,
    reservedNameExemptions,
  };
}

function validateServiceStart(start) {
  if (start === undefined) return;
  if (!start || typeof start !== 'object' || Array.isArray(start)) {
    throw new ManifestError('清单 service.start 必须是对象');
  }
  assertKnownKeys(start, 'service.start', SERVICE_START_ALLOWED_KEYS);
  if (start.args !== undefined) {
    if (!Array.isArray(start.args) || !start.args.every((item) => typeof item === 'string')) {
      throw new ManifestError('清单 service.start.args 必须是字符串数组');
    }
  }
  if (start.environment !== undefined) {
    if (!start.environment || typeof start.environment !== 'object' || Array.isArray(start.environment)) {
      throw new ManifestError('清单 service.start.environment 必须是对象');
    }
    for (const [k, v] of Object.entries(start.environment)) {
      if (!k || k.includes('=') || k.includes('\0')) {
        throw new ManifestError(`清单 service.start.environment 变量名不合法：${k}`);
      }
      if (typeof v !== 'string' || v.includes('\0')) {
        throw new ManifestError(`清单 service.start.environment 变量值不合法：${k}`);
      }
    }
  }
}

function validateServiceReady(ready) {
  if (ready == null) throw new ManifestError('清单 service.ready 不能为空');
  if (typeof ready !== 'object' || Array.isArray(ready)) {
    throw new ManifestError('清单 service.ready 必须是对象');
  }
  assertKnownKeys(ready, 'service.ready', SERVICE_READY_ALLOWED_KEYS);
  const kind = scalarTrimmed(ready.type);
  if (kind !== 'log') {
    throw new ManifestError(`清单 service.ready.type 必须为 log：${kind || '(empty)'}`);
  }
  requiredText(ready.match, 'service.ready.match');
  if (ready.timeoutSeconds !== undefined) {
    if (
      typeof ready.timeoutSeconds !== 'number' ||
      !Number.isSafeInteger(ready.timeoutSeconds) ||
      ready.timeoutSeconds <= 0
    ) {
      throw new ManifestError(`清单 service.ready.timeoutSeconds 必须为正整数：${ready.timeoutSeconds}`);
    }
  }
}

function validateServiceStop(stop) {
  if (stop == null) throw new ManifestError('清单 service.stop 不能为空');
  if (typeof stop !== 'object' || Array.isArray(stop)) {
    throw new ManifestError('清单 service.stop 必须是对象');
  }
  assertKnownKeys(stop, 'service.stop', SERVICE_STOP_ALLOWED_KEYS);
  const kind = scalarTrimmed(stop.type);
  if (kind !== 'terminate') {
    throw new ManifestError(`清单 service.stop.type 必须为 terminate：${kind || '(empty)'}`);
  }
}

function parseCommands(rawCommands) {
  if (rawCommands === undefined) return [];
  if (!Array.isArray(rawCommands)) {
    throw new ManifestError('清单 commands 必须是数组');
  }
  const commands = [];
  const seen = new Set();
  for (let i = 0; i < rawCommands.length; i++) {
    const field = `commands[${i}]`;
    const item = rawCommands[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ManifestError(`清单 ${field} 必须是对象`);
    }
    assertKnownKeys(item, field, COMMAND_ALLOWED_KEYS);
    const id = scalarTrimmed(item.id);
    const title = scalarTrimmed(item.title);
    if (!isSafeId(id)) throw new ManifestError(`清单 ${field}.id 不合法：${id}`);
    if (seen.has(id)) throw new ManifestError(`清单 ${field}.id 重复：${id}`);
    if (!title) throw new ManifestError(`清单 ${field}.title 不能为空`);
    if ([...title].length > COMMAND_TITLE_MAX_LENGTH) {
      throw new ManifestError(`清单 ${field}.title 不能超过 ${COMMAND_TITLE_MAX_LENGTH} 字`);
    }
    seen.add(id);
    commands.push({ id, title });
  }
  return commands;
}

function parseReservedNameExemptions(rawExemptions) {
  if (rawExemptions == null) return [];
  if (!Array.isArray(rawExemptions)) {
    throw new ManifestError('reservedNameExemptions 必须是数组');
  }
  const exemptions = [];
  const seen = new Set();
  for (let i = 0; i < rawExemptions.length; i++) {
    const field = `reservedNameExemptions[${i}]`;
    const item = rawExemptions[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ManifestError(`${field} 必须是对象`);
    }
    for (const k of Object.keys(item)) {
      if (k !== 'name' && k !== 'reason') {
        throw new ManifestError(`${field} 不支持的字段 ${k}`);
      }
    }
    const name = scalarTrimmed(item.name);
    const reason = scalarTrimmed(item.reason);
    if (!name) throw new ManifestError(`${field}.name 不能为空`);
    if (!reason) throw new ManifestError(`${field}.reason 不能为空`);
    if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
      throw new ManifestError(`${field}.name 必须是单个目录名: ${name}`);
    }
    if (seen.has(name)) throw new ManifestError(`${field}.name 重复: ${name}`);
    seen.add(name);
    exemptions.push({ name, reason });
  }
  return exemptions;
}

export function loadFwManifest(appDir) {
  const protocolDir = locateFwProtocolDir(appDir);
  const manifestPath = path.join(protocolDir, FW_MANIFEST_FILE_NAME);
  if (!fs.existsSync(manifestPath)) {
    throw new ManifestError(`找不到应用清单：${FW_MANIFEST_FILE_NAME}`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new ManifestError(`解析应用清单失败：${err.message}`);
  }
  return { manifestPath, facts: parseFwManifest(raw) };
}

export function buildCatalogIcon(appDir, iconRel) {
  const norm = normalizeRelativePath(iconRel, 'package.icon');
  const ext = path.extname(norm).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.svg' ? 'image/svg+xml' : null;
  if (!mime) throw new ValidationError('清单 package.icon 只支持 .png 或 .svg 图标');

  const fullPath = path.join(appDir, ...norm.split('/'));
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    throw new ValidationError(`图标文件不存在：${norm}`);
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new ValidationError(`图标必须是非空文件：${norm}`);
  }
  const dataUrl = `data:${mime};base64,${fs.readFileSync(fullPath).toString('base64')}`;
  if (dataUrl.length > CATALOG_ICON_MAX_DATA_URL_LEN) {
    throw new ValidationError(`图标转为商店图标后过大：${norm}`);
  }
  return { type: 'data', dataUrl };
}

/**
 * Pack a raw Windows app ZIP into a standardized FastWindow store package ZIP.
 */
export function packFwStorePackage(appDir, facts, rawZipPath, outDir) {
  const version = readVersionSource(appDir, facts.versionSource);
  const iconSrc = path.join(appDir, ...facts.icon.split('/'));
  if (!fs.existsSync(iconSrc) || !fs.statSync(iconSrc).isFile()) {
    throw new PackageError(`图标文件不存在：${facts.icon}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `rw-fw-pack-${facts.id}-`));
  try {
    unpackZipSafe(rawZipPath, tmpDir);

    const iconTarget = storeIconPackagePath(facts.icon);
    const iconDest = path.join(tmpDir, ...iconTarget.split('/'));
    fs.mkdirSync(path.dirname(iconDest), { recursive: true });
    fs.copyFileSync(iconSrc, iconDest);

    const storeManifest = {
      type: facts.appType,
      id: facts.id,
      name: facts.name,
      description: facts.description,
      version,
      package: {
        windowsExecutable: facts.executable,
        icon: iconTarget,
      },
    };
    if (facts.service !== null) {
      storeManifest.service = facts.service;
    }
    if (facts.commands.length > 0) {
      storeManifest.commands = facts.commands;
    }
    fs.writeFileSync(
      path.join(tmpDir, FW_MANIFEST_FILE_NAME),
      `${JSON.stringify(storeManifest, null, 2)}\n`,
      'utf8',
    );

    const resolvedOut = path.resolve(outDir);
    fs.mkdirSync(resolvedOut, { recursive: true });
    const targetPath = path.join(resolvedOut, path.basename(rawZipPath));
    packZipDir(tmpDir, targetPath);
    return {
      version,
      artifact: artifactFacts(targetPath),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function stableEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Verify a FastWindow store package ZIP offline against its source manifest.
 */
export function verifyFwStorePackage(appDir, facts, storeZipPath) {
  const version = readVersionSource(appDir, facts.versionSource);
  const artifact = artifactFacts(storeZipPath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `rw-fw-verify-${facts.id}-`));
  try {
    unpackZipSafe(artifact.path, tmpDir);

    const checks = [];
    const manifestPath = path.join(tmpDir, FW_MANIFEST_FILE_NAME);
    if (!fs.existsSync(manifestPath)) {
      throw new VerifyError(`商店包缺少 ${FW_MANIFEST_FILE_NAME}`);
    }
    let packaged;
    try {
      packaged = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      throw new VerifyError(`解析商店包内 fw-app.json 失败：${err.message}`);
    }

    const assertField = (actual, expected, label) => {
      if (!stableEqual(actual, expected)) {
        throw new VerifyError(
          `${label} 与源清单不一致：包内=${JSON.stringify(actual)}，源=${JSON.stringify(expected)}`,
        );
      }
    };
    assertField(packaged.type ?? null, facts.appType, '清单 type');
    assertField(packaged.id ?? null, facts.id, '清单 id');
    assertField(packaged.name ?? null, facts.name, '清单 name');
    assertField(packaged.description ?? null, facts.description, '清单 description');
    const pkgCommands = packaged.commands == null
      ? []
      : Array.isArray(packaged.commands)
        ? packaged.commands.map((c) => ({ id: scalarTrimmed(c?.id), title: scalarTrimmed(c?.title) }))
        : packaged.commands;
    assertField(pkgCommands, facts.commands, '清单 commands');
    const actualService = Object.prototype.hasOwnProperty.call(packaged, 'service')
      ? packaged.service
      : undefined;
    const expectedService = facts.service === null ? undefined : facts.service;
    if (!stableEqual(actualService, expectedService)) {
      throw new VerifyError(
        `清单 service 与源清单不一致：包内=${JSON.stringify(actualService)}，源=${JSON.stringify(expectedService)}`,
      );
    }
    assertField(packaged.package?.windowsExecutable ?? null, facts.executable, '清单 windowsExecutable');
    assertField(packaged.package?.icon ?? null, storeIconPackagePath(facts.icon), '清单 icon');
    assertField(scalarTrimmed(packaged.version), version, '包内版本');
    checks.push({ name: 'packaged-manifest', ok: true });

    const iconRel = normalizeRelativePath(scalarTrimmed(packaged.package?.icon), 'package.icon');
    const iconFile = path.join(tmpDir, ...iconRel.split('/'));
    if (!fs.existsSync(iconFile) || !fs.statSync(iconFile).isFile() || fs.statSync(iconFile).size === 0) {
      throw new VerifyError(`商店包缺少图标或图标为空文件：${iconRel}`);
    }
    checks.push({ name: 'icon', ok: true, detail: iconRel });

    const exeFile = path.join(tmpDir, ...facts.executable.split('/'));
    if (!fs.existsSync(exeFile)) {
      throw new VerifyError(`商店包缺少入口程序：${facts.executable}`);
    }
    checks.push({ name: 'windows-executable', ok: true, detail: facts.executable });

    const reservedDir = path.join(tmpDir, RESERVED_DATA_DIR_NAME);
    const exempted = facts.reservedNameExemptions.some((e) => e.name === RESERVED_DATA_DIR_NAME);
    if (fs.existsSync(reservedDir) && !exempted) {
      throw new VerifyError(`商店包不允许包含保留数据目录：${RESERVED_DATA_DIR_NAME}`);
    }
    checks.push({ name: 'no-reserved-data-dir', ok: true });

    return { appId: facts.id, version, artifact, checks };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function buildFwEntryTemplates(facts, version, icon) {
  return {
    entryTemplate: {
      type: facts.appType,
      id: facts.id,
      name: facts.name,
      description: facts.description,
      version,
      icon,
      platforms: {
        windows: {
          downloadUrl: '{{downloadUrl}}',
          sha256: '{{sha256}}',
          sizeBytes: '{{sizeBytes}}',
        },
      },
      commands: facts.commands,
    },
    historyEntryTemplate: {
      version: '{{version}}',
      tag: '{{tag}}',
      updatedAt: '{{generatedAt}}',
      platforms: {
        windows: {
          downloadUrl: '{{downloadUrl}}',
          sha256: '{{sha256}}',
          sizeBytes: '{{sizeBytes}}',
        },
      },
    },
  };
}

function locateRawZip(options) {
  if (options.rawZip) return path.resolve(options.rawZip);
  const dir = path.resolve(options.artifactDir || '');
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new ValidationError('必须通过 --raw-zip 或 --artifact-dir 指定原始应用 ZIP');
  }
  const zips = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip'))
    .map((e) => path.join(dir, e.name));
  if (zips.length !== 1) {
    throw new PackageError(`期望在 ${dir} 中找到唯一一个 .zip 成品，实际找到 ${zips.length} 个`);
  }
  return zips[0];
}

export async function runFwAppRelease(options, apiClient) {
  const repoDir = path.resolve(options.repoDir || '.');
  const appDir = path.resolve(repoDir, options.appDir || '.');
  const { manifestPath, facts } = loadFwManifest(appDir);
  const releaseRepo = options.releaseRepo || resolveGitOriginRepo(repoDir);
  const rawZipPath = locateRawZip(options);
  const icon = buildCatalogIcon(appDir, facts.icon);

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), `rw-fw-out-${facts.id}-`));
  try {
    const packed = packFwStorePackage(appDir, facts, rawZipPath, tmpOut);
    const verified = verifyFwStorePackage(appDir, facts, packed.artifact.path);
    const { entryTemplate, historyEntryTemplate } = buildFwEntryTemplates(facts, verified.version, icon);

    const publishResult = await publishRelease(apiClient, {
      releaseRepo,
      id: facts.id,
      version: verified.version,
      tagTemplate: 'v{id}-{version}',
      name: `${facts.name} v${verified.version}`,
      body: facts.description,
      assets: [verified.artifact.path],
      entryTemplate,
      historyEntryTemplate,
      dryRun: Boolean(options.dryRun),
      force: Boolean(options.force),
      index: options.noIndex
        ? { mode: 'none' }
        : {
            mode: 'aggregate-array',
            repo: options.indexRepo || DEFAULT_FW_INDEX_REPO,
            branch: options.indexBranch || DEFAULT_FW_INDEX_BRANCH,
            file: options.indexFile || DEFAULT_FW_INDEX_FILE,
            arrayField: 'apps',
            idField: 'id',
            versionField: 'version',
            sortBy: 'name',
            timestampField: 'generatedAt',
            historyField: 'versions',
            requireExistingIndex: true,
          },
    });

    return {
      channel: 'fw-app',
      manifestPath,
      checks: verified.checks,
      ...publishResult,
    };
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}
