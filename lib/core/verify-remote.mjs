import { ValidationError, VerifyError } from './errors.mjs';
import { isSafeId, parseSemverStrict, validateGitHubOwnerRepo } from './semver.mjs';

const DOWNLOAD_URL_KEY_RE = /^(?:.*_)?(?:download|asset|archive|package|installer|checksums?)_?url$/i;
const PRIMARY_DOWNLOAD_URL_KEY_RE = /^(?:download_?url)$/i;
const GITHUB_RELEASE_DOWNLOAD_PATH_RE = /^\/([^/]+)\/([^/]+)\/releases\/download\/.+\/[^/]+$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchesItem(item, { idField, scopeFields = {} }, id) {
  if (!isPlainObject(item)) return false;
  if (String(item[idField] ?? '').trim() !== id.trim()) return false;
  for (const [key, expected] of Object.entries(scopeFields)) {
    if (String(item[key] ?? '').trim() !== String(expected).trim()) {
      return false;
    }
  }
  return true;
}

function collectVersionStrings(records, versionField) {
  const seen = new Set();
  const ordered = [];
  for (const rec of records) {
    const ver = String(rec?.[versionField] ?? '').trim();
    if (ver && !seen.has(ver)) {
      seen.add(ver);
      ordered.push(ver);
    }
  }
  return ordered;
}

/**
 * Extract pre-existing historical version strings for `id` from an index snapshot.
 * Mirrors `index-engine.mjs` history semantics across all 3 index modes,
 * including legacy single-version entry seeding when `historyField` is absent.
 */
export function extractExistingVersions(existingDoc, indexTarget, id) {
  if (!isPlainObject(existingDoc) || !isPlainObject(indexTarget)) return [];
  const mode = indexTarget.mode;
  const trimmedId = String(id ?? '').trim();
  if (!trimmedId) return [];

  if (mode === 'aggregate-array') {
    const {
      arrayField,
      idField = 'id',
      versionField = 'version',
      historyField = null,
      scopeFields = {},
    } = indexTarget;
    if (!historyField || !versionField || !Array.isArray(existingDoc[arrayField])) return [];
    const item = existingDoc[arrayField].find((entry) => matchesItem(entry, { idField, scopeFields }, trimmedId));
    if (!item) return [];
    if (Array.isArray(item[historyField])) {
      return collectVersionStrings(item[historyField], versionField);
    }
    if (item[historyField] === undefined) {
      const legacyVersion = String(item[versionField] ?? '').trim();
      return legacyVersion ? [legacyVersion] : [];
    }
    return [];
  }

  if (mode === 'aggregate-history') {
    const {
      arrayField = 'artifacts',
      idField = 'id',
      versionsField = 'versions',
      versionField = 'version',
      scopeFields = {},
    } = indexTarget;
    if (!versionField || !Array.isArray(existingDoc[arrayField])) return [];
    const item = existingDoc[arrayField].find((entry) => matchesItem(entry, { idField, scopeFields }, trimmedId));
    if (!item || !Array.isArray(item[versionsField])) return [];
    return collectVersionStrings(item[versionsField], versionField);
  }

  if (mode === 'top-level-object') {
    const {
      objectField,
      versionField = 'version',
      historyField = null,
    } = indexTarget;
    if (!historyField || !versionField || !objectField) return [];
    const obj = existingDoc[objectField];
    if (!isPlainObject(obj)) return [];
    if (Array.isArray(obj[historyField])) {
      return collectVersionStrings(obj[historyField], versionField);
    }
    if (obj[historyField] === undefined) {
      const legacyVersion = String(obj[versionField] ?? '').trim();
      return legacyVersion ? [legacyVersion] : [];
    }
    return [];
  }

  return [];
}

/**
 * Strictly verify that a download URL targets `https://github.com/{releaseRepo}/releases/download/...`
 * and NEVER targets the pure index repository `indexRepo`.
 */
export function assertReleaseDownloadUrl(rawUrl, releaseRepo, indexRepo = null) {
  const validReleaseRepo = validateGitHubOwnerRepo(releaseRepo, 'releaseRepo');
  const validIndexRepo = indexRepo ? validateGitHubOwnerRepo(indexRepo, 'indexRepo') : null;

  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new VerifyError(`资产下载链接为空或无效：${String(rawUrl)}`);
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VerifyError(`资产下载链接不是合法 URL：${trimmed}`);
  }

  const host = parsed.hostname.toLowerCase();
  const isDistinctIndexRepo =
    validIndexRepo !== null && validIndexRepo.toLowerCase() !== validReleaseRepo.toLowerCase();

  if (
    isDistinctIndexRepo &&
    (host === 'github.com' || host === 'raw.githubusercontent.com') &&
    parsed.pathname.toLowerCase().startsWith(`/${validIndexRepo.toLowerCase()}/`)
  ) {
    throw new VerifyError(
      `资产下载链接严禁指向纯索引仓库 ${validIndexRepo}（必须指向发布仓库 ${validReleaseRepo}）：${trimmed}`,
    );
  }

  if (parsed.protocol !== 'https:' || host !== 'github.com') {
    throw new VerifyError(
      `资产下载链接必须指向发布仓库 ${validReleaseRepo} 的 GitHub Release（https://github.com/${validReleaseRepo}/releases/download/...），实际为：${trimmed}`,
    );
  }

  const match = GITHUB_RELEASE_DOWNLOAD_PATH_RE.exec(parsed.pathname);
  if (!match) {
    throw new VerifyError(
      `资产下载链接不符合 GitHub Release 下载路径格式（期望 https://github.com/${validReleaseRepo}/releases/download/<tag>/<file>），实际为：${trimmed}`,
    );
  }

  const urlRepo = `${match[1]}/${match[2]}`;
  if (isDistinctIndexRepo && urlRepo.toLowerCase() === validIndexRepo.toLowerCase()) {
    throw new VerifyError(
      `资产下载链接严禁指向纯索引仓库 ${validIndexRepo}（必须指向发布仓库 ${validReleaseRepo}）：${trimmed}`,
    );
  }
  if (urlRepo.toLowerCase() !== validReleaseRepo.toLowerCase()) {
    throw new VerifyError(
      `资产下载链接指向了错误仓库 ${urlRepo}（期望发布仓库 ${validReleaseRepo}）：${trimmed}`,
    );
  }

  return trimmed;
}

function readSiblingSizeBytes(obj) {
  const candidate = obj.sizeBytes !== undefined ? obj.sizeBytes : obj.size_bytes;
  if (candidate === undefined || candidate === null) return null;
  if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0) {
    return candidate;
  }
  return null;
}

/**
 * Recursively collect download URLs (and unambiguous sibling `sizeBytes` values)
 * from a JSON index entry while skipping configured keys (such as older history arrays).
 * @returns {Array<{ url: string, sizeBytes: number | null }>}
 */
export function collectDownloadUrlsFromValue(value, { skipKeys = new Set() } = {}) {
  const results = [];

  function walk(node) {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!isPlainObject(node)) return;

    const entries = Object.entries(node);
    const urlEntries = [];
    for (const [key, val] of entries) {
      if (skipKeys.has(key)) continue;
      if (typeof val === 'string') {
        const isUrlKey = DOWNLOAD_URL_KEY_RE.test(key);
        const isReleaseDownload = val.includes('/releases/download/');
        if (isUrlKey || isReleaseDownload) {
          urlEntries.push([key, val]);
        }
      }
    }

    const siblingSize = readSiblingSizeBytes(node);
    for (const [key, val] of urlEntries) {
      const canAttachSize =
        siblingSize !== null && (PRIMARY_DOWNLOAD_URL_KEY_RE.test(key) || urlEntries.length === 1);
      results.push({ url: val.trim(), sizeBytes: canAttachSize ? siblingSize : null });
    }

    for (const [key, val] of entries) {
      if (skipKeys.has(key)) continue;
      if (val !== null && typeof val === 'object') {
        walk(val);
      }
    }
  }

  walk(value);
  return results;
}

function assertHistoryIntegrity(historyRecords, { versionField, publishedVersion, previousVersions, label }) {
  if (!Array.isArray(historyRecords)) {
    throw new VerifyError(`${label} 历史记录字段必须是数组`);
  }
  const presentVersions = new Set(collectVersionStrings(historyRecords, versionField));
  if (versionField && !presentVersions.has(publishedVersion)) {
    throw new VerifyError(`${label} 历史记录中未找到本次发布版本 ${publishedVersion}`);
  }
  const missing = [];
  for (const prev of previousVersions) {
    if (!presentVersions.has(prev)) {
      missing.push(prev);
    }
  }
  if (missing.length > 0) {
    throw new VerifyError(
      `${label} 历史版本发生丢失（缺少历史版本：${missing.join(', ')}）`,
    );
  }
  return [...previousVersions];
}

function verifyIndexDocumentAndExtractEntries(doc, indexTarget, { id, version, previousVersions }) {
  if (!isPlainObject(doc)) {
    throw new VerifyError('远端索引文件根节点必须是 JSON 对象');
  }

  const mode = indexTarget.mode;
  if (mode === 'aggregate-array') {
    const {
      arrayField,
      idField = 'id',
      versionField = 'version',
      historyField = null,
      scopeFields = {},
    } = indexTarget;
    if (!arrayField || typeof arrayField !== 'string') {
      throw new ValidationError('aggregate-array 模式必须指定 arrayField');
    }
    const items = doc[arrayField];
    if (!Array.isArray(items)) {
      throw new VerifyError(`远端索引字段 \`${arrayField}\` 必须是数组`);
    }
    const matches = items.filter((item) => matchesItem(item, { idField, scopeFields }, id));
    if (matches.length === 0) {
      throw new VerifyError(`远端索引 \`${arrayField}\` 中未找到条目 ${id}`);
    }
    if (matches.length > 1) {
      throw new VerifyError(`远端索引 \`${arrayField}\` 中存在 ${matches.length} 条重复条目 ${id}`);
    }
    const item = matches[0];
    if (versionField) {
      const actualVersion = String(item[versionField] ?? '').trim();
      if (actualVersion !== version) {
        throw new VerifyError(
          `远端索引条目 ${id} 版本不一致（期望 ${version}，实际 ${actualVersion || '(empty)'}）`,
        );
      }
    }

    const entriesToInspect = [];
    let verifiedHistoricalVersions = [];
    if (historyField) {
      verifiedHistoricalVersions = assertHistoryIntegrity(item[historyField], {
        versionField,
        publishedVersion: version,
        previousVersions,
        label: `远端索引条目 ${id}.${historyField}`,
      });
      entriesToInspect.push({ node: item, skipKeys: new Set([historyField]) });
      if (versionField) {
        const currentHistoryRecords = item[historyField].filter(
          (rec) => String(rec?.[versionField] ?? '').trim() === version,
        );
        for (const rec of currentHistoryRecords) {
          entriesToInspect.push({ node: rec, skipKeys: new Set() });
        }
      }
    } else {
      if (previousVersions.length > 0) {
        throw new VerifyError(
          `远端索引条目 ${id} 未配置 historyField，无法校验历史版本：${previousVersions.join(', ')}`,
        );
      }
      entriesToInspect.push({ node: item, skipKeys: new Set() });
    }
    return { entriesToInspect, verifiedHistoricalVersions };
  }

  if (mode === 'aggregate-history') {
    const {
      arrayField = 'artifacts',
      idField = 'id',
      versionsField = 'versions',
      versionField = 'version',
      scopeFields = {},
    } = indexTarget;
    const items = doc[arrayField];
    if (!Array.isArray(items)) {
      throw new VerifyError(`远端索引字段 \`${arrayField}\` 必须是数组`);
    }
    const matches = items.filter((item) => matchesItem(item, { idField, scopeFields }, id));
    if (matches.length === 0) {
      throw new VerifyError(`远端索引 \`${arrayField}\` 中未找到条目 ${id}`);
    }
    if (matches.length > 1) {
      throw new VerifyError(`远端索引 \`${arrayField}\` 中存在 ${matches.length} 条重复条目 ${id}`);
    }
    const item = matches[0];
    const records = item[versionsField];
    const verifiedHistoricalVersions = assertHistoryIntegrity(records, {
      versionField,
      publishedVersion: version,
      previousVersions,
      label: `远端索引条目 ${id}.${versionsField}`,
    });
    const currentRecords = records.filter(
      (rec) => String(rec?.[versionField] ?? '').trim() === version,
    );
    if (currentRecords.length !== 1) {
      throw new VerifyError(
        `远端索引条目 ${id}.${versionsField} 中版本 ${version} 数量异常（实际 ${currentRecords.length} 条）`,
      );
    }
    return {
      entriesToInspect: [{ node: currentRecords[0], skipKeys: new Set() }],
      verifiedHistoricalVersions,
    };
  }

  if (mode === 'top-level-object') {
    const {
      objectField,
      idField = 'id',
      versionField = 'version',
      historyField = null,
    } = indexTarget;
    if (!objectField || typeof objectField !== 'string') {
      throw new ValidationError('top-level-object 模式必须指定 objectField');
    }
    const obj = doc[objectField];
    if (!isPlainObject(obj)) {
      throw new VerifyError(`远端索引字段 \`${objectField}\` 必须是 JSON 对象`);
    }
    if (obj[idField] !== undefined && String(obj[idField] ?? '').trim() !== id) {
      throw new VerifyError(
        `远端索引字段 \`${objectField}.${idField}\` 不一致（期望 ${id}，实际 ${String(obj[idField])}）`,
      );
    }
    if (versionField) {
      const actualVersion = String(obj[versionField] ?? '').trim();
      if (actualVersion !== version) {
        throw new VerifyError(
          `远端索引字段 \`${objectField}.${versionField}\` 不一致（期望 ${version}，实际 ${actualVersion || '(empty)'}）`,
        );
      }
    }

    const entriesToInspect = [];
    let verifiedHistoricalVersions = [];
    if (historyField) {
      verifiedHistoricalVersions = assertHistoryIntegrity(obj[historyField], {
        versionField,
        publishedVersion: version,
        previousVersions,
        label: `远端索引字段 ${objectField}.${historyField}`,
      });
      entriesToInspect.push({ node: obj, skipKeys: new Set([historyField]) });
      if (versionField) {
        const currentHistoryRecords = obj[historyField].filter(
          (rec) => String(rec?.[versionField] ?? '').trim() === version,
        );
        for (const rec of currentHistoryRecords) {
          entriesToInspect.push({ node: rec, skipKeys: new Set() });
        }
      }
    } else {
      if (previousVersions.length > 0) {
        throw new VerifyError(
          `远端索引字段 ${objectField} 未配置 historyField，无法校验历史版本：${previousVersions.join(', ')}`,
        );
      }
      entriesToInspect.push({ node: obj, skipKeys: new Set() });
    }
    return { entriesToInspect, verifiedHistoricalVersions };
  }

  throw new ValidationError(`不支持的索引模式：${mode}`);
}

function requireClientMethod(apiClient, name) {
  if (!apiClient || typeof apiClient[name] !== 'function') {
    throw new ValidationError(`apiClient 缺少必要方法：${name}`);
  }
}

/**
 * Post-publish remote index & cross-repo release integrity verifier.
 *
 * Performs 3 strict fail-fast invariants:
 * 1. Pure index repo zero-artifact invariant: 0 GitHub Releases and 0 Git Tags on `index.repo`.
 * 2. Remote index re-read & history integrity: published `(id, version)` is persisted and
 *    every pre-existing historical version remains intact.
 * 3. Cross-repo download URL origin, reachability & exact byte-size equality.
 */
export async function verifyRemoteIndex(apiClient, options) {
  if (!isPlainObject(options)) {
    throw new ValidationError('verifyRemoteIndex 参数必须是对象');
  }
  const releaseRepo = validateGitHubOwnerRepo(options.releaseRepo, 'releaseRepo');
  if (!isSafeId(options.id)) {
    throw new ValidationError(`id 格式不合法：${options.id}`);
  }
  const id = options.id.trim();
  const version = parseSemverStrict(options.version);
  if (!version) {
    throw new ValidationError(`版本号必须是严格的 x.y.z 格式：${options.version}`);
  }

  const indexTarget = options.index;
  if (!isPlainObject(indexTarget) || !indexTarget.mode || indexTarget.mode === 'none') {
    throw new ValidationError('verifyRemoteIndex 必须提供有效的 index 配置（mode 不能为 none）');
  }
  const indexRepo = validateGitHubOwnerRepo(indexTarget.repo || releaseRepo, 'indexRepo');
  const indexBranch = String(indexTarget.branch || 'main').trim();
  const indexFile = String(indexTarget.file || '').trim();
  if (!indexFile) {
    throw new ValidationError('verifyRemoteIndex 必须提供 index.file');
  }

  const shouldCheckPureIndexRepo =
    options.verifyPureIndexRepo !== undefined
      ? Boolean(options.verifyPureIndexRepo)
      : indexRepo.toLowerCase() !== releaseRepo.toLowerCase();
  const allowAnonymous = Boolean(options.allowAnonymous);
  const probeTimeoutMs = options.probeTimeoutMs;
  const assets = Array.isArray(options.assets) ? options.assets : [];
  const previousVersions = Array.isArray(options.previousVersions)
    ? [...new Set(options.previousVersions.map((v) => String(v ?? '').trim()).filter(Boolean))]
    : [];

  requireClientMethod(apiClient, 'getRepoFile');
  requireClientMethod(apiClient, 'probeAssetUrl');
  if (shouldCheckPureIndexRepo) {
    requireClientMethod(apiClient, 'listReleases');
    requireClientMethod(apiClient, 'listTags');
  }

  // Check 1: Pure index repo zero-artifact invariant (0 Releases & 0 Tags).
  let indexRepoReleasesCount = null;
  let indexRepoTagsCount = null;
  if (shouldCheckPureIndexRepo) {
    let releases;
    try {
      releases = await apiClient.listReleases(indexRepo, { perPage: 1, allowAnonymous });
    } catch (err) {
      if (err instanceof VerifyError) throw err;
      throw new VerifyError(`查询纯索引仓 ${indexRepo} 的 Releases 失败：${err.message}`);
    }
    if (!Array.isArray(releases)) {
      throw new VerifyError(`查询纯索引仓 ${indexRepo} 的 Releases 响应无效`);
    }
    if (releases.length > 0) {
      const sample = releases[0]?.tag_name || releases[0]?.name || String(releases[0]?.id ?? 'unknown');
      throw new VerifyError(
        `纯索引仓 ${indexRepo} 违反零制品不变量：检测到 GitHub Release（${sample}），纯索引仓严禁存在任何 Release`,
      );
    }
    indexRepoReleasesCount = 0;

    let tags;
    try {
      tags = await apiClient.listTags(indexRepo, { perPage: 1, allowAnonymous });
    } catch (err) {
      if (err instanceof VerifyError) throw err;
      throw new VerifyError(`查询纯索引仓 ${indexRepo} 的 Tags 失败：${err.message}`);
    }
    if (!Array.isArray(tags)) {
      throw new VerifyError(`查询纯索引仓 ${indexRepo} 的 Tags 响应无效`);
    }
    if (tags.length > 0) {
      const sample = tags[0]?.name || 'unknown';
      throw new VerifyError(
        `纯索引仓 ${indexRepo} 违反零制品不变量：检测到 Git Tag（${sample}），纯索引仓严禁存在任何 Tag`,
      );
    }
    indexRepoTagsCount = 0;
  }

  // Check 2: Re-fetch remote index and verify published entry + historical version integrity.
  let remote;
  try {
    remote = await apiClient.getRepoFile(indexRepo, indexFile, indexBranch, { allowAnonymous });
  } catch (err) {
    if (err instanceof VerifyError) throw err;
    throw new VerifyError(
      `回读远端索引文件失败（${indexRepo}@${indexBranch}:${indexFile}）：${err.message}`,
    );
  }
  if (!remote || typeof remote.content !== 'string') {
    throw new VerifyError(`远端索引文件不存在：${indexRepo}@${indexBranch}:${indexFile}`);
  }

  let remoteDoc;
  try {
    remoteDoc = JSON.parse(remote.content);
  } catch (err) {
    throw new VerifyError(`远端索引文件 ${indexFile} 不是合法的 JSON：${err.message}`);
  }

  const { entriesToInspect, verifiedHistoricalVersions } = verifyIndexDocumentAndExtractEntries(
    remoteDoc,
    indexTarget,
    { id, version, previousVersions },
  );

  // Check 3: Cross-repo download URL presence, origin guard, reachability & exact byte-size match.
  const remoteUrlMap = new Map(); // url -> sizeBytes | null
  for (const { node, skipKeys } of entriesToInspect) {
    for (const found of collectDownloadUrlsFromValue(node, { skipKeys })) {
      if (remoteUrlMap.has(found.url)) {
        const existingSize = remoteUrlMap.get(found.url);
        if (existingSize !== null && found.sizeBytes !== null && existingSize !== found.sizeBytes) {
          throw new VerifyError(
            `远端索引条目中同一资产链接记录了冲突的 sizeBytes（${existingSize} vs ${found.sizeBytes}）：${found.url}`,
          );
        }
        if (existingSize === null && found.sizeBytes !== null) {
          remoteUrlMap.set(found.url, found.sizeBytes);
        }
      } else {
        remoteUrlMap.set(found.url, found.sizeBytes);
      }
    }
  }

  const requiredInRemote =
    options.expectedEntryUrls !== undefined
      ? options.expectedEntryUrls
      : assets.map((asset) => asset.downloadUrl);

  for (const expectedUrl of requiredInRemote) {
    if (!remoteUrlMap.has(expectedUrl)) {
      throw new VerifyError(`远端索引条目 ${id}@${version} 缺少预期的资产下载链接：${expectedUrl}`);
    }
  }

  const probeTargets = new Map(); // url -> { url, expectedSizeBytes }
  for (const asset of assets) {
    if (!isPlainObject(asset) || typeof asset.downloadUrl !== 'string' || !asset.downloadUrl.trim()) {
      throw new ValidationError('verifyRemoteIndex 的 assets 条目必须包含非空 downloadUrl');
    }
    if (typeof asset.sizeBytes !== 'number' || !Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes <= 0) {
      throw new ValidationError(
        `verifyRemoteIndex 的 assets 条目必须包含正整数 sizeBytes：${asset.downloadUrl}`,
      );
    }
    const url = asset.downloadUrl.trim();
    if (remoteUrlMap.has(url)) {
      const recordedSize = remoteUrlMap.get(url);
      if (recordedSize !== null && recordedSize !== asset.sizeBytes) {
        throw new VerifyError(
          `远端索引记录的 sizeBytes（${recordedSize}）与发布资产实际大小（${asset.sizeBytes}）不一致：${url}`,
        );
      }
    }
    probeTargets.set(url, { url, expectedSizeBytes: asset.sizeBytes });
  }

  for (const [url, recordedSize] of remoteUrlMap.entries()) {
    if (!probeTargets.has(url)) {
      probeTargets.set(url, { url, expectedSizeBytes: recordedSize });
    }
  }

  if (probeTargets.size === 0) {
    throw new VerifyError(`远端索引条目 ${id}@${version} 未包含任何可复核的资产下载链接`);
  }

  // Validate ALL download URLs strictly before issuing network probes.
  const indexRepoGuard = shouldCheckPureIndexRepo ? indexRepo : null;
  for (const target of probeTargets.values()) {
    assertReleaseDownloadUrl(target.url, releaseRepo, indexRepoGuard);
  }

  const verifiedAssets = [];
  for (const target of probeTargets.values()) {
    let probe;
    try {
      probe = await apiClient.probeAssetUrl(target.url, { timeoutMs: probeTimeoutMs });
    } catch (err) {
      if (err instanceof VerifyError) throw err;
      throw new VerifyError(`探测资产下载链接失败（${target.url}）：${err.message}`);
    }

    const status = Number(probe?.status);
    const isOk = Number.isInteger(status) && status >= 200 && status < 300;
    if (!isOk) {
      throw new VerifyError(
        `资产下载链接不可达（HTTP ${Number.isFinite(status) ? status : 'unknown'}）：${target.url}`,
      );
    }

    const actualSize =
      typeof probe?.contentLength === 'number' && Number.isSafeInteger(probe.contentLength)
        ? probe.contentLength
        : null;

    if (target.expectedSizeBytes !== null) {
      if (actualSize === null || actualSize !== target.expectedSizeBytes) {
        throw new VerifyError(
          `资产字节大小校验失败（期望 ${target.expectedSizeBytes} 字节，远端返回 ${actualSize ?? '缺失'} 字节）：${target.url}`,
        );
      }
    }

    verifiedAssets.push({
      url: target.url,
      expectedSizeBytes: target.expectedSizeBytes,
      actualSizeBytes: actualSize,
      status,
      method: probe?.method || 'HEAD',
    });
  }

  return {
    ok: true,
    releaseRepo,
    indexRepo,
    indexBranch,
    indexFile,
    indexMode: indexTarget.mode,
    id,
    version,
    pureIndexRepoChecked: shouldCheckPureIndexRepo,
    indexRepoReleasesCount,
    indexRepoTagsCount,
    verifiedHistoricalVersions,
    verifiedAssets,
  };
}
