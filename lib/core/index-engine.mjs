import { IndexError, ValidationError } from './errors.mjs';
import { compareSemverStrict, isSafeId, parseSemverStrict } from './semver.mjs';

/**
 * Render a release tag from template (`{id}`, `{version}`).
 */
export function renderTag(template, id, version) {
  return String(template).replaceAll('{id}', id).replaceAll('{version}', version);
}

/**
 * Render an index entry template with release context placeholders.
 * Supports:
 * - exact `"{{assets}}"` -> asset array
 * - exact `"{{sizeBytes}}"` -> number (primary asset)
 * - exact `"{{assets[i].sizeBytes}}"` -> number
 * - string interpolation for `{{id}}`, `{{version}}`, `{{tag}}`, `{{releaseRepo}}`,
 *   `{{releaseRepoUrl}}`, `{{releaseUrl}}`, `{{generatedAt}}`, `{{downloadUrl}}`,
 *   `{{sha256}}`, `{{fileName}}`, `{{sizeBytes}}`, `{{assets[i].*}}`.
 */
export function renderEntryTemplate(template, ctx) {
  if (Array.isArray(template)) {
    return template.map((item) => renderEntryTemplate(item, ctx));
  }
  if (template !== null && typeof template === 'object') {
    const rendered = {};
    for (const [key, value] of Object.entries(template)) {
      rendered[key] = renderEntryTemplate(value, ctx);
    }
    return rendered;
  }
  if (typeof template === 'string') {
    return renderStringValue(template, ctx);
  }
  return template;
}

function renderStringValue(raw, ctx) {
  if (raw === '{{assets}}') {
    return structuredClone(ctx.assets);
  }
  if (raw === '{{sizeBytes}}') {
    return requirePrimaryAsset(ctx, 'sizeBytes').sizeBytes;
  }
  const exactIndexedSize = /^\{\{assets\[(\d+)\]\.sizeBytes\}\}$/.exec(raw);
  if (exactIndexedSize) {
    const idx = Number(exactIndexedSize[1]);
    return requireAssetAt(ctx, idx, `assets[${idx}].sizeBytes`).sizeBytes;
  }

  return raw.replace(/\{\{([^}]+)\}\}/g, (match, token) => {
    const resolved = resolveToken(token, ctx);
    return resolved === null ? match : resolved;
  });
}

function resolveToken(token, ctx) {
  switch (token) {
    case 'id':
      return ctx.id;
    case 'version':
      return ctx.version;
    case 'tag':
      return ctx.tag;
    case 'releaseRepo':
      return ctx.releaseRepo;
    case 'releaseRepoUrl':
      return ctx.releaseRepoUrl;
    case 'releaseUrl':
      return ctx.releaseUrl;
    case 'generatedAt':
      return ctx.generatedAt;
    case 'downloadUrl':
      return requirePrimaryAsset(ctx, token).downloadUrl;
    case 'sha256':
      return requirePrimaryAsset(ctx, token).sha256;
    case 'fileName':
      return requirePrimaryAsset(ctx, token).name;
    case 'sizeBytes':
      return String(requirePrimaryAsset(ctx, token).sizeBytes);
    case 'assets':
      throw new IndexError('占位符 `{{assets}}` 必须作为完整字符串字段值使用');
    default:
      break;
  }

  const assetMatch = /^assets\[(\d+)\]\.([A-Za-z0-9_]+)$/.exec(token);
  if (!assetMatch) return null;
  const idx = Number(assetMatch[1]);
  const field = assetMatch[2];
  const asset = requireAssetAt(ctx, idx, token);
  switch (field) {
    case 'downloadUrl':
      return asset.downloadUrl;
    case 'sha256':
      return asset.sha256;
    case 'fileName':
    case 'name':
      return asset.name;
    case 'sizeBytes':
      return String(asset.sizeBytes);
    default:
      throw new IndexError(`占位符 \`{{${token}}}\` 包含不支持的资产字段：${field}`);
  }
}

function requirePrimaryAsset(ctx, token) {
  if (!ctx.assets || ctx.assets.length === 0) {
    throw new IndexError(`占位符 \`{{${token}}}\` 至少需要一个上传资产`);
  }
  return ctx.assets[0];
}

function requireAssetAt(ctx, index, token) {
  if (!ctx.assets || index < 0 || index >= ctx.assets.length) {
    throw new IndexError(
      `占位符 \`{{${token}}}\` 引用资产 #${index}，但仅提供了 ${ctx.assets?.length ?? 0} 个资产`,
    );
  }
  return ctx.assets[index];
}

/**
 * Evaluate monotonic SemVer policy cleanly across live, dry-run, and force modes.
 */
export function evaluateVersionPolicy(newVersion, publishedVersion, { dryRun = false, force = false } = {}) {
  if (!parseSemverStrict(newVersion)) {
    throw new ValidationError(`版本号必须是严格的 x.y.z 格式：${newVersion}`);
  }
  if (!publishedVersion) {
    return { status: 'ok', replaceExisting: false, publishedVersion: null };
  }
  const cmp = compareSemverStrict(newVersion, publishedVersion);
  if (cmp < 0) {
    throw new IndexError(
      `版本号 ${newVersion} 不允许回退至低于远端已发布版本 ${publishedVersion}`,
    );
  }
  if (cmp === 0) {
    if (dryRun) {
      return {
        status: 'already-published-dry-run-only',
        replaceExisting: true,
        publishedVersion,
      };
    }
    if (force) {
      return {
        status: 'force-overwrite',
        replaceExisting: true,
        publishedVersion,
      };
    }
    throw new IndexError(
      `版本号 ${newVersion} 必须严格大于远端已发布版本 ${publishedVersion}；如确需覆写同版本资产与索引请显式启用 force`,
    );
  }
  return { status: 'ok', replaceExisting: false, publishedVersion };
}

function matchesItem(item, { idField, scopeFields = {} }, id) {
  if (!item || typeof item !== 'object') return false;
  if (String(item[idField] ?? '').trim() !== id.trim()) return false;
  for (const [key, expected] of Object.entries(scopeFields)) {
    if (String(item[key] ?? '').trim() !== String(expected).trim()) {
      return false;
    }
  }
  return true;
}

function sortItems(items, { sortBy, idField }) {
  const field = sortBy || idField;
  items.sort((left, right) => {
    const a = String(left?.[field] ?? '');
    const b = String(right?.[field] ?? '');
    if (a !== b) return a < b ? -1 : 1;
    const idA = String(left?.[idField] ?? '');
    const idB = String(right?.[idField] ?? '');
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
}

function attachHistory(entry, previousItem, explicitHistoryEntry, { historyField, versionField }, id, newVersion, replaceExisting) {
  let history = [];
  if (previousItem) {
    if (previousItem[historyField] === undefined) {
      // Seed history from legacy single-version entry.
      const seeded = structuredClone(previousItem);
      delete seeded[historyField];
      history = [seeded];
    } else if (Array.isArray(previousItem[historyField])) {
      history = structuredClone(previousItem[historyField]);
    } else {
      throw new IndexError(`远端索引条目 \`${id}\` 的 \`${historyField}\` 字段必须是数组`);
    }
  }

  if (versionField) {
    const existingIdx = history.findIndex(
      (rec) => String(rec?.[versionField] ?? '').trim() === newVersion,
    );
    if (existingIdx !== -1) {
      if (!replaceExisting) {
        throw new IndexError(`索引条目 \`${id}\` 的历史记录 \`${historyField}\` 已包含版本 \`${newVersion}\``);
      }
      history.splice(existingIdx, 1);
    }
  }

  const snapshot = explicitHistoryEntry
    ? structuredClone(explicitHistoryEntry)
    : (() => {
        const cloned = structuredClone(entry);
        delete cloned[historyField];
        return cloned;
      })();
  history.push(snapshot);
  entry[historyField] = history;
}

/**
 * Upsert an entry into an `aggregate-array` static JSON index (FastWindow, Eucli CLI, CP Plugin).
 */
export function upsertAggregateArrayIndex(
  existing,
  target,
  { id, version, entry, historyEntry = null, generatedAt, dryRun = false, force = false },
) {
  if (!isSafeId(id)) {
    throw new ValidationError(`id 格式不合法：${id}`);
  }
  const {
    arrayField,
    idField = 'id',
    versionField = 'version',
    sortBy = idField,
    timestampField = 'generatedAt',
    historyField = null,
    requireExistingIndex = false,
    scopeFields = {},
  } = target;

  if (existing == null && requireExistingIndex) {
    throw new IndexError('远端索引文件不存在且 requireExistingIndex 为 true');
  }

  const root = existing == null ? {} : structuredClone(existing);
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    throw new IndexError('远端索引文件必须是 JSON 对象');
  }

  let items;
  if (root[arrayField] === undefined) {
    items = [];
  } else if (Array.isArray(root[arrayField])) {
    items = root[arrayField];
  } else {
    throw new IndexError(`远端索引字段 \`${arrayField}\` 必须是数组`);
  }

  const previousItem = items.find((item) => matchesItem(item, { idField, scopeFields }, id)) || null;
  const publishedVersion = previousItem && versionField
    ? String(previousItem[versionField] ?? '').trim() || null
    : null;
  if (previousItem && versionField && !publishedVersion) {
    throw new IndexError(`索引条目 \`${id}\` 缺少字符串字段 \`${versionField}\``);
  }

  const policy = evaluateVersionPolicy(version, publishedVersion, { dryRun, force });

  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new IndexError('索引条目必须是 JSON 对象');
  }
  if (String(entry[idField] ?? '').trim() !== id.trim()) {
    throw new IndexError(`索引条目 ${idField} 与目标 id (${id}) 不一致`);
  }

  const nextEntry = structuredClone(entry);
  if (historyField) {
    attachHistory(
      nextEntry,
      previousItem,
      historyEntry,
      { historyField, versionField },
      id,
      version,
      policy.replaceExisting,
    );
  }

  const remaining = items.filter((item) => !matchesItem(item, { idField, scopeFields }, id));
  remaining.push(nextEntry);
  sortItems(remaining, { sortBy, idField });

  root[arrayField] = remaining;
  if (timestampField) {
    root[timestampField] = generatedAt;
  }

  return { document: root, versionPolicy: policy };
}

/**
 * Upsert one version record into an `aggregate-history` static JSON index (eucli-box-series-release v2).
 */
export function upsertAggregateHistoryIndex(
  existing,
  target,
  { id, version, versionEntry, itemMeta = null, generatedAt, dryRun = false, force = false },
) {
  if (!isSafeId(id)) {
    throw new ValidationError(`id 格式不合法：${id}`);
  }
  const {
    arrayField = 'artifacts',
    idField = 'id',
    versionsField = 'versions',
    versionField = 'version',
    sortBy = null,
    timestampField = 'updatedAt',
    requireExistingIndex = false,
    scopeFields = {},
  } = target;

  if (existing == null && requireExistingIndex) {
    throw new IndexError('远端索引文件不存在且 requireExistingIndex 为 true');
  }
  if (!versionEntry || typeof versionEntry !== 'object' || Array.isArray(versionEntry)) {
    throw new IndexError('历史版本条目必须是 JSON 对象');
  }

  const root = existing == null ? {} : structuredClone(existing);
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    throw new IndexError('远端索引文件必须是 JSON 对象');
  }

  let items;
  if (root[arrayField] === undefined) {
    items = [];
  } else if (Array.isArray(root[arrayField])) {
    items = root[arrayField];
  } else {
    throw new IndexError(`远端索引字段 \`${arrayField}\` 必须是数组`);
  }

  const existingPos = items.findIndex((item) => matchesItem(item, { idField, scopeFields }, id));
  let itemObj = {};
  let existingVersions = [];
  if (existingPos !== -1) {
    const current = items[existingPos];
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw new IndexError('索引条目必须是 JSON 对象');
    }
    itemObj = structuredClone(current);
    if (!Array.isArray(itemObj[versionsField])) {
      throw new IndexError(`索引条目 \`${id}\` 的 \`${versionsField}\` 必须是数组`);
    }
    existingVersions = itemObj[versionsField];
  }

  let highest = null;
  if (versionField) {
    for (const rec of existingVersions) {
      const ver = String(rec?.[versionField] ?? '').trim();
      if (!ver) {
        throw new IndexError(`索引条目 \`${id}\` 的历史记录缺少 \`${versionField}\` 字段`);
      }
      if (!highest || compareSemverStrict(ver, highest) > 0) {
        highest = ver;
      }
    }
  }

  const policy = evaluateVersionPolicy(version, highest, { dryRun, force });

  if (itemMeta !== null) {
    if (typeof itemMeta !== 'object' || Array.isArray(itemMeta)) {
      throw new IndexError('itemMeta 必须是 JSON 对象');
    }
    for (const [k, v] of Object.entries(itemMeta)) {
      if (k !== versionsField) {
        itemObj[k] = structuredClone(v);
      }
    }
  }
  itemObj[idField] = id.trim();
  for (const [k, v] of Object.entries(scopeFields)) {
    itemObj[k] = String(v).trim();
  }

  const nextVersions = existingVersions.filter((rec) => {
    if (!policy.replaceExisting || !versionField) return true;
    return String(rec?.[versionField] ?? '').trim() !== version;
  });
  nextVersions.push(structuredClone(versionEntry));
  itemObj[versionsField] = nextVersions;

  if (existingPos !== -1) {
    items.splice(existingPos, 1);
  }
  items.push(itemObj);
  if (sortBy) {
    sortItems(items, { sortBy, idField });
  }

  root[arrayField] = items;
  if (timestampField) {
    root[timestampField] = generatedAt;
  }

  return { document: root, versionPolicy: policy };
}

/**
 * Upsert a top-level object field (e.g. `catalog.host` in FastWindow store catalog)
 * while preserving sibling fields and appending full version history when configured.
 */
export function upsertTopLevelObjectIndex(
  existing,
  target,
  { id, version, entry, historyEntry = null, generatedAt, dryRun = false, force = false },
) {
  if (!isSafeId(id)) {
    throw new ValidationError(`id 格式不合法：${id}`);
  }
  const {
    objectField,
    versionField = 'version',
    timestampField = 'generatedAt',
    historyField = null,
    requireExistingIndex = false,
  } = target;

  if (!objectField || typeof objectField !== 'string') {
    throw new ValidationError('top-level-object 索引模式必须指定 objectField');
  }
  if (existing == null && requireExistingIndex) {
    throw new IndexError('远端索引文件不存在且 requireExistingIndex 为 true');
  }

  const root = existing == null ? {} : structuredClone(existing);
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    throw new IndexError('远端索引文件必须是 JSON 对象');
  }

  const previousObj = root[objectField];
  if (previousObj !== undefined && (previousObj === null || typeof previousObj !== 'object' || Array.isArray(previousObj))) {
    throw new IndexError(`远端索引字段 \`${objectField}\` 必须是 JSON 对象`);
  }

  const publishedVersion =
    previousObj && versionField ? String(previousObj[versionField] ?? '').trim() || null : null;
  if (previousObj && versionField && !publishedVersion) {
    throw new IndexError(`远端索引字段 \`${objectField}\` 缺少字符串字段 \`${versionField}\``);
  }

  const policy = evaluateVersionPolicy(version, publishedVersion, { dryRun, force });

  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new IndexError('索引对象必须是 JSON 对象');
  }

  const nextEntry = structuredClone(entry);
  if (historyField) {
    attachHistory(
      nextEntry,
      previousObj || null,
      historyEntry,
      { historyField, versionField },
      id,
      version,
      policy.replaceExisting,
    );
  }

  root[objectField] = nextEntry;
  if (timestampField) {
    root[timestampField] = generatedAt;
  }

  return { document: root, versionPolicy: policy };
}

/**
 * Serialize index JSON deterministically with 2-space indent + trailing newline.
 */
export function renderIndexJson(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}
