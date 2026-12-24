import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationError } from './errors.mjs';

const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;
const GITHUB_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * Whether `value` is a safe identifier (`^[A-Za-z0-9_-]+$` after trimming).
 */
export function isSafeId(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && SAFE_ID_RE.test(trimmed);
}

/**
 * Parse a strict `x.y.z` SemVer string (no `v` prefix, no leading zeroes).
 * Returns trimmed version string or `null`.
 */
export function parseSemverStrict(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const segments = trimmed.split('.');
  if (segments.length !== 3) return null;
  const valid = segments.every((seg) => {
    if (!/^\d+$/.test(seg)) return false;
    return seg === '0' || !seg.startsWith('0');
  });
  return valid ? trimmed : null;
}

/**
 * Compare two strict `x.y.z` SemVer strings numerically.
 * Returns -1, 0, or 1. Throws ValidationError on invalid versions.
 */
export function compareSemverStrict(left, right) {
  const l = parseSemverStrict(left);
  const r = parseSemverStrict(right);
  if (!l || !r) {
    throw new ValidationError(`版本号必须是严格的 x.y.z 格式：${left} / ${right}`);
  }
  const lParts = l.split('.');
  const rParts = r.split('.');
  for (let i = 0; i < 3; i++) {
    const a = lParts[i];
    const b = rParts[i];
    if (a.length !== b.length) return a.length < b.length ? -1 : 1;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

/**
 * Detect Windows drive prefix such as `C:` or `d:`.
 */
export function hasWindowsDrivePrefix(value) {
  return value.length >= 2 && /^[A-Za-z]:/.test(value);
}

/**
 * Normalize a manifest-declared relative path to forward slashes.
 * Rejects empty strings, null bytes, absolute paths, drive prefixes, and `.` / `..` / empty segments.
 */
export function normalizeRelativePath(value, field = 'path') {
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} 不能为空`);
  }
  if (value.includes('\0')) {
    throw new ValidationError(`${field} 不安全：包含空字符`);
  }
  const normalized = value.trim().replace(/\\/g, '/');
  if (!normalized) {
    throw new ValidationError(`${field} 不能为空`);
  }
  if (normalized.startsWith('/') || hasWindowsDrivePrefix(normalized)) {
    throw new ValidationError(`${field} 不允许是绝对路径：${normalized}`);
  }
  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw new ValidationError(`${field} 不安全：${normalized}`);
    }
  }
  return normalized;
}

/**
 * Validate a single-segment filename (no directory separators).
 */
export function normalizeSingleFilename(value, field = 'filename') {
  const normalized = normalizeRelativePath(value, field);
  if (normalized.includes('/')) {
    throw new ValidationError(`${field} 必须是单段文件名（不允许包含子目录）：${normalized}`);
  }
  return normalized;
}

/**
 * Validate a strict GitHub `owner/repo` slug.
 */
export function validateGitHubOwnerRepo(raw, field = 'GitHub 仓库标识') {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ValidationError(`${field} 不能为空（期望 owner/repo）`);
  }
  const trimmed = raw.trim();
  if (trimmed.includes('://') || trimmed.includes('@') || trimmed.includes(':')) {
    throw new ValidationError(`${field} 必须是 owner/repo 格式：${trimmed}`);
  }
  return parseOwnerRepoSegments(trimmed, field);
}

/**
 * Parse a GitHub repository identifier or remote URL into canonical `owner/repo`.
 */
export function parseGitHubOwnerRepo(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ValidationError('GitHub 仓库标识不能为空（期望 owner/repo 或 GitHub 远程地址）');
  }
  const trimmed = raw.trim();
  const slug = extractGitHubRemoteSlug(trimmed);
  if (slug !== null) {
    return parseOwnerRepoSegments(slug, 'GitHub 仓库地址');
  }
  if (trimmed.includes('://') || trimmed.includes('@') || trimmed.includes(':')) {
    throw new ValidationError(
      `仅支持 GitHub 仓库地址（owner/repo、https://github.com/owner/repo、git@github.com:owner/repo、ssh://git@github.com/owner/repo）：${trimmed}`,
    );
  }
  return parseOwnerRepoSegments(trimmed, 'GitHub 仓库标识');
}

function extractGitHubRemoteSlug(trimmed) {
  const prefixes = ['https://github.com/', 'ssh://git@github.com/', 'git@github.com:'];
  const lower = trimmed.toLowerCase();
  for (const prefix of prefixes) {
    if (lower.startsWith(prefix)) {
      let rest = trimmed.slice(prefix.length).replace(/\/+$/, '');
      if (rest.toLowerCase().endsWith('.git')) {
        rest = rest.slice(0, -4);
      }
      return rest;
    }
  }
  return null;
}

function parseOwnerRepoSegments(slug, field) {
  const parts = slug.split('/');
  if (parts.length !== 2) {
    throw new ValidationError(`${field} 无效（期望 owner/repo）：${slug}`);
  }
  const [owner, repo] = parts;
  if (
    !owner ||
    !repo ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    owner.startsWith('-') ||
    owner.endsWith('-') ||
    owner.startsWith('.') ||
    owner.endsWith('.') ||
    repo.startsWith('.') ||
    repo.endsWith('.') ||
    !GITHUB_OWNER_RE.test(owner) ||
    !GITHUB_REPO_RE.test(repo)
  ) {
    throw new ValidationError(`${field} 无效（期望 owner/repo）：${slug}`);
  }
  return `${owner}/${repo}`;
}

/**
 * Resolve `owner/repo` from `git -C <repoDir> remote get-url origin`.
 */
export function resolveGitOriginRepo(repoDir) {
  const res = spawnSync('git', ['-C', repoDir, 'remote', 'get-url', 'origin'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error) {
    throw new ValidationError(`执行 git remote get-url origin 失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr || '').trim();
    throw new ValidationError(
      `无法从仓库 ${repoDir} 读取 git origin 远程地址（请配置 GitHub origin 或显式指定 --release-repo）${detail ? `：${detail}` : ''}`,
    );
  }
  const remoteUrl = (res.stdout || '').trim();
  if (!remoteUrl) {
    throw new ValidationError(`仓库 ${repoDir} 的 git origin 远程地址为空`);
  }
  const slug = extractGitHubRemoteSlug(remoteUrl);
  if (slug === null) {
    throw new ValidationError(`仓库 ${repoDir} 的 git origin 不是 GitHub 远程地址：${remoteUrl}`);
  }
  return parseOwnerRepoSegments(slug, 'git origin 远程地址');
}

/**
 * Read strict `x.y.z` version from a `.json` or `.toml` versionSource under `rootDir`.
 */
export function readVersionSource(rootDir, versionSource) {
  const rel = normalizeRelativePath(versionSource, 'versionSource');
  const fullPath = path.join(rootDir, rel);
  let text;
  try {
    text = fs.readFileSync(fullPath, 'utf8');
  } catch (err) {
    throw new ValidationError(`读取 versionSource（${rel}）失败：${err.message}`);
  }
  const ext = path.extname(rel).toLowerCase();
  let rawVersion = '';
  if (ext === '.json') {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new ValidationError(`解析 versionSource（${rel}）失败：${err.message}`);
    }
    rawVersion = typeof parsed?.version === 'string'
      ? parsed.version
      : parsed?.version == null
        ? ''
        : String(parsed.version);
  } else if (ext === '.toml') {
    rawVersion = extractTomlVersion(text);
  } else {
    throw new ValidationError(`versionSource 只支持 .json 或 .toml 文件：${rel}`);
  }

  const version = parseSemverStrict(rawVersion);
  if (!version) {
    const detail = rawVersion.trim() || '(empty)';
    throw new ValidationError(`versionSource 版本无效：${detail}`);
  }
  return version;
}

/**
 * Minimal strict TOML version reader: prefers `[package].version`, falls back to root `version`.
 */
function extractTomlVersion(text) {
  let currentSection = '';
  let rootVersion = '';
  let packageVersion = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      continue;
    }

    const kvMatch = /^version\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(line);
    if (!kvMatch) continue;
    const value = kvMatch[1] ?? kvMatch[2] ?? '';
    if (currentSection === 'package' && !packageVersion) {
      packageVersion = value;
    } else if (currentSection === '' && !rootVersion) {
      rootVersion = value;
    }
  }

  return packageVersion || rootVersion;
}

function stripTomlComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
    } else if (!inDouble && ch === "'") {
      inSingle = !inSingle;
    } else if (!inDouble && !inSingle && ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Check whether `haystack` contains `version` as a bounded version token
 * (not adjacent to an ASCII digit or `.`).
 */
export function containsVersionToken(haystack, version) {
  if (!haystack || !version) return false;
  let idx = haystack.indexOf(version);
  while (idx !== -1) {
    const leftOk = idx === 0 || !isVersionBoundaryChar(haystack[idx - 1]);
    const rightIdx = idx + version.length;
    const rightOk = rightIdx === haystack.length || !isVersionBoundaryChar(haystack[rightIdx]);
    if (leftOk && rightOk) return true;
    idx = haystack.indexOf(version, idx + 1);
  }
  return false;
}

function isVersionBoundaryChar(ch) {
  return (ch >= '0' && ch <= '9') || ch === '.';
}

/**
 * Current UTC timestamp in RFC 3339 millisecond precision.
 */
export function nowRfc3339Utc() {
  return new Date().toISOString();
}
