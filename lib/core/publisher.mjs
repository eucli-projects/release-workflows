import { ConflictError, IndexError, ValidationError, VerifyError, formatMissingIndexTokenError } from './errors.mjs';
import {
  renderEntryTemplate,
  renderIndexJson,
  renderTag,
  upsertAggregateArrayIndex,
  upsertAggregateHistoryIndex,
  upsertTopLevelObjectIndex,
} from './index-engine.mjs';
import { isSafeId, nowRfc3339Utc, parseSemverStrict, validateGitHubOwnerRepo } from './semver.mjs';
import { artifactFacts } from './sha256.mjs';
import {
  collectDownloadUrlsFromValue,
  extractExistingVersions,
  verifyRemoteIndex,
} from './verify-remote.mjs';

const MAX_INDEX_COMMIT_ATTEMPTS = 3;

function collectUniqueAssets(assetPaths) {
  if (!Array.isArray(assetPaths) || assetPaths.length === 0) {
    throw new ValidationError('至少需要提供一个待上传资产文件');
  }
  const seen = new Set();
  const artifacts = [];
  for (const assetPath of assetPaths) {
    const facts = artifactFacts(assetPath);
    if (seen.has(facts.fileName)) {
      throw new ValidationError(`存在重复的上传资产文件名：${facts.fileName}`);
    }
    seen.add(facts.fileName);
    artifacts.push(facts);
  }
  return artifacts;
}

function buildUploadedAssetMeta(artifacts, releaseRepo, tag) {
  return artifacts.map((facts) => ({
    name: facts.fileName,
    downloadUrl: `https://github.com/${releaseRepo}/releases/download/${tag}/${facts.fileName}`,
    sha256: facts.sha256,
    sizeBytes: facts.sizeBytes,
  }));
}

function parseRemoteIndexJson(filePath, content) {
  try {
    return JSON.parse(content);
  } catch (err) {
    throw new IndexError(`远端索引文件 \`${filePath}\` 不是合法的 JSON：${err.message}`);
  }
}

function applyIndexUpdate(existingDoc, indexTarget, { id, version, entry, historyEntry, itemMeta, generatedAt, dryRun, force }) {
  if (indexTarget.mode === 'aggregate-array') {
    return upsertAggregateArrayIndex(existingDoc, indexTarget, {
      id,
      version,
      entry,
      historyEntry,
      generatedAt,
      dryRun,
      force,
    });
  }
  if (indexTarget.mode === 'aggregate-history') {
    return upsertAggregateHistoryIndex(existingDoc, indexTarget, {
      id,
      version,
      versionEntry: entry,
      itemMeta,
      generatedAt,
      dryRun,
      force,
    });
  }
  if (indexTarget.mode === 'top-level-object') {
    return upsertTopLevelObjectIndex(existingDoc, indexTarget, {
      id,
      version,
      entry,
      historyEntry,
      generatedAt,
      dryRun,
      force,
    });
  }
  throw new ValidationError(`不支持的索引模式：${indexTarget.mode}`);
}

async function rollbackUploadedRelease(apiClient, releaseRepo, tag, state) {
  if (state.createdReleaseId !== null) {
    await apiClient.deleteRelease(releaseRepo, state.createdReleaseId);
    await apiClient.deleteTagRef(releaseRepo, tag);
    return;
  }
  for (const assetId of state.uploadedAssetIds) {
    await apiClient.deleteReleaseAsset(releaseRepo, assetId);
  }
}

async function ensureReleaseAndUploadAssets(apiClient, releaseRepo, { tag, name, body, artifacts, force }) {
  const existing = await apiClient.getReleaseByTag(releaseRepo, tag);
  let release;
  const state = { createdReleaseId: null, uploadedAssetIds: [] };

  if (existing) {
    if (!force) {
      const existingNames = new Set((existing.assets || []).map((a) => a.name));
      const collisions = artifacts.filter((a) => existingNames.has(a.fileName)).map((a) => a.fileName);
      if (collisions.length > 0) {
        throw new ValidationError(
          `Release ${tag} 已存在同名资产（${collisions.join(', ')}）；如确需覆写请显式启用 force`,
        );
      }
    } else {
      const byName = new Map((existing.assets || []).map((a) => [a.name, a]));
      for (const artifact of artifacts) {
        const colliding = byName.get(artifact.fileName);
        if (colliding) {
          await apiClient.deleteReleaseAsset(releaseRepo, colliding.id);
        }
      }
    }
    release = existing;
  } else {
    release = await apiClient.createRelease(releaseRepo, { tag, name, body });
    state.createdReleaseId = release.id;
  }

  try {
    for (const artifact of artifacts) {
      const uploaded = await apiClient.uploadReleaseAsset(release, {
        fileName: artifact.fileName,
        filePath: artifact.path,
        sizeBytes: artifact.sizeBytes,
      });
      if (uploaded?.id != null) {
        state.uploadedAssetIds.push(uploaded.id);
      }
    }
  } catch (uploadError) {
    try {
      await rollbackUploadedRelease(apiClient, releaseRepo, tag, state);
    } catch (rollbackError) {
      throw new Error(
        `上传 Release 资产失败：${uploadError.message}；且回滚失败：${rollbackError.message}`,
      );
    }
    throw uploadError;
  }

  return { release, state };
}

/**
 * Execute an atomic release + index publish transaction.
 */
export async function publishRelease(apiClient, spec) {
  const releaseRepo = validateGitHubOwnerRepo(spec.releaseRepo, 'releaseRepo');
  if (!isSafeId(spec.id)) {
    throw new ValidationError(`id 格式不合法：${spec.id}`);
  }
  const id = spec.id.trim();
  const version = parseSemverStrict(spec.version);
  if (!version) {
    throw new ValidationError(`版本号必须是严格的 x.y.z 格式：${spec.version}`);
  }
  const artifacts = collectUniqueAssets(spec.assets);
  const tag = spec.tagOverride?.trim() || renderTag(spec.tagTemplate, id, version);
  const dryRun = Boolean(spec.dryRun);
  const force = Boolean(spec.force);
  const skipRemoteVerify = Boolean(spec.skipRemoteVerify);
  const indexTarget = spec.index && spec.index.mode !== 'none' ? spec.index : null;
  const indexRepo = indexTarget
    ? validateGitHubOwnerRepo(indexTarget.repo || releaseRepo, 'indexRepo')
    : null;
  const indexBranch = indexTarget?.branch || 'main';
  const indexFile = indexTarget?.file || '';

  // Fail-fast token preflight before any remote mutation.
  if (!dryRun) {
    if (!apiClient.hasReleaseToken()) {
      throw new ValidationError('缺少 GITHUB_TOKEN / RELEASE_TOKEN，无法上传 Release 资产');
    }
    if (indexTarget && !apiClient.hasIndexWriteToken(releaseRepo, indexRepo)) {
      throw new ValidationError(formatMissingIndexTokenError(releaseRepo, indexRepo));
    }
  }

  const generatedAt = spec.generatedAt || nowRfc3339Utc();
  const uploadedAssets = buildUploadedAssetMeta(artifacts, releaseRepo, tag);
  const ctx = {
    id,
    version,
    tag,
    releaseRepo,
    releaseRepoUrl: `https://github.com/${releaseRepo}`,
    releaseUrl: `https://github.com/${releaseRepo}/releases/tag/${tag}`,
    generatedAt,
    assets: uploadedAssets,
  };

  let snapshot = null;
  let renderedEntry = null;
  let renderedHistoryEntry = null;
  let renderedItemMeta = null;
  let versionPolicy = { status: 'no-index', replaceExisting: false, publishedVersion: null };

  if (indexTarget) {
    const remote = await apiClient.getRepoFile(indexRepo, indexFile, indexBranch, {
      allowAnonymous: dryRun,
    });
    const existingDoc = remote ? parseRemoteIndexJson(indexFile, remote.content) : null;

    renderedEntry = renderEntryTemplate(spec.entryTemplate, ctx);
    renderedHistoryEntry = spec.historyEntryTemplate
      ? renderEntryTemplate(spec.historyEntryTemplate, ctx)
      : null;
    renderedItemMeta = spec.itemMetaTemplate
      ? renderEntryTemplate(spec.itemMetaTemplate, ctx)
      : null;

    const preflight = applyIndexUpdate(existingDoc, indexTarget, {
      id,
      version,
      entry: renderedEntry,
      historyEntry: renderedHistoryEntry,
      itemMeta: renderedItemMeta,
      generatedAt,
      dryRun,
      force,
    });
    versionPolicy = preflight.versionPolicy;
    snapshot = { remote, existingDoc };
  }

  const indexUrl = indexTarget
    ? `https://raw.githubusercontent.com/${indexRepo}/${indexBranch}/${indexFile}`
    : null;

  if (dryRun) {
    return {
      dryRun: true,
      id,
      version,
      tag,
      releaseRepo,
      indexRepo,
      indexPath: indexTarget ? indexFile : null,
      indexUrl,
      releaseUrl: null,
      indexCommitUrl: null,
      versionPolicy,
      assets: uploadedAssets,
      entry: renderedEntry,
      historyEntry: renderedHistoryEntry,
      itemMeta: renderedItemMeta,
      remoteVerification: null,
    };
  }

  const releaseName = (spec.name || '').trim() || tag;
  const releaseBody = (spec.body || '').trim() || `Automated release for ${id} ${version}`;
  const { release, state } = await ensureReleaseAndUploadAssets(apiClient, releaseRepo, {
    tag,
    name: releaseName,
    body: releaseBody,
    artifacts,
    force,
  });

  let indexCommitUrl = null;
  let committedSnapshot = snapshot;
  if (indexTarget) {
    const commitMessage = `Update ${indexFile} (${id} ${version})`;
    try {
      let currentSnapshot = snapshot;
      for (let attempt = 1; attempt <= MAX_INDEX_COMMIT_ATTEMPTS; attempt++) {
        const { document } = applyIndexUpdate(currentSnapshot.existingDoc, indexTarget, {
          id,
          version,
          entry: renderedEntry,
          historyEntry: renderedHistoryEntry,
          itemMeta: renderedItemMeta,
          generatedAt,
          dryRun: false,
          force,
        });
        const content = renderIndexJson(document);
        try {
          indexCommitUrl = await apiClient.putRepoFile(
            indexRepo,
            indexFile,
            indexBranch,
            commitMessage,
            content,
            currentSnapshot.remote?.sha || null,
            { releaseRepo },
          );
          committedSnapshot = currentSnapshot;
          break;
        } catch (err) {
          if (err instanceof ConflictError && attempt < MAX_INDEX_COMMIT_ATTEMPTS) {
            const refreshed = await apiClient.getRepoFile(indexRepo, indexFile, indexBranch);
            const refreshedDoc = refreshed ? parseRemoteIndexJson(indexFile, refreshed.content) : null;
            currentSnapshot = { remote: refreshed, existingDoc: refreshedDoc };
            continue;
          }
          throw err;
        }
      }
    } catch (indexError) {
      try {
        await rollbackUploadedRelease(apiClient, releaseRepo, tag, state);
      } catch (rollbackError) {
        throw new Error(
          `更新远端索引失败：${indexError.message}；且回滚已上传 Release 失败：${rollbackError.message}`,
        );
      }
      throw indexError;
    }
  }

  let remoteVerification = null;
  if (indexTarget && !skipRemoteVerify) {
    const previousVersions = extractExistingVersions(
      committedSnapshot?.existingDoc ?? null,
      indexTarget,
      id,
    );
    const renderedUrls = [
      ...collectDownloadUrlsFromValue(renderedEntry),
      ...collectDownloadUrlsFromValue(renderedHistoryEntry),
    ].map((item) => item.url);
    const expectedEntryUrls =
      renderedUrls.length > 0 ? [...new Set(renderedUrls)] : undefined;

    try {
      remoteVerification = await verifyRemoteIndex(apiClient, {
        releaseRepo,
        index: indexTarget,
        id,
        version,
        assets: uploadedAssets,
        expectedEntryUrls,
        previousVersions,
      });
    } catch (verifyErr) {
      const detail = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
      const wrapped = new VerifyError(
        `发布后远端索引复核失败（注意：Release ${tag} 与远端索引 ${indexRepo}@${indexBranch}:${indexFile} 已写入，未自动回滚）：${detail}`,
      );
      wrapped.cause = verifyErr;
      throw wrapped;
    }
  }

  return {
    dryRun: false,
    id,
    version,
    tag,
    releaseRepo,
    indexRepo,
    indexPath: indexTarget ? indexFile : null,
    indexUrl,
    releaseUrl: release.html_url || ctx.releaseUrl,
    indexCommitUrl,
    versionPolicy,
    assets: uploadedAssets,
    entry: renderedEntry,
    historyEntry: renderedHistoryEntry,
    itemMeta: renderedItemMeta,
    remoteVerification,
  };
}
