#!/usr/bin/env node
/**
 * Pure generic release core CLI.
 * Executes atomic GitHub Release asset uploads and static JSON index updates
 * from a declarative JSON publish spec, inspects a remote static JSON index,
 * or verifies post-publish remote index & cross-repo asset integrity.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  GitHubApiClient,
  ValidationError,
  artifactFacts,
  collectDownloadUrlsFromValue,
  nowRfc3339Utc,
  publishRelease,
  renderEntryTemplate,
  renderTag,
  verifyRemoteIndex,
} from '../lib/index.mjs';

function printUsage() {
  console.log(`Usage:
  node bin/publish.mjs <command> [options]

Commands:
  publish        Execute an atomic Release + static JSON index transaction from a JSON spec file
  inspect-index  Fetch and print a remote static JSON index file
  verify-remote  Verify pure index repo zero-artifact invariant, remote index persistence & asset URLs

Options (publish):
  --spec <file>               Path to JSON publish specification file
  --dry-run                   Verify and preview index update without mutating GitHub
  --force                     Overwrite existing release assets & same-version index snapshot
  --skip-remote-verify        Explicitly skip post-publish remote index verification
  --json                      Print machine-readable JSON result

Options (inspect-index):
  --index-repo <slug>         Target index repository (owner/repo)
  --index-file <path>         Index file path inside the repository
  --index-branch <name>       Branch name (default: main)

Options (verify-remote):
  --spec <file>               Optional JSON publish spec file (flags override spec values)
  --release-repo <slug>       Release repository hosting GitHub Releases (owner/repo)
  --index-repo <slug>         Target pure index repository (owner/repo)
  --index-file <path>         Index file path inside the index repository
  --index-branch <name>       Branch name (default: main)
  --index-mode <mode>         aggregate-array | aggregate-history | top-level-object
  --id <id>                   Published entry identifier
  --version <x.y.z>           Published strict SemVer version
  --array-field <name>        Array field name (aggregate-array / aggregate-history)
  --object-field <name>       Object field name (top-level-object)
  --id-field <name>           ID field name (default: id)
  --version-field <name>      Version field name (default: version)
  --versions-field <name>     History array field for aggregate-history (default: versions)
  --history-field <name>      History array field for aggregate-array / top-level-object
  --scope <key=value>         Scope filter pair (repeatable)
  --previous-version <x.y.z>  Pre-existing historical version that must remain present (repeatable)
  --json                      Print machine-readable JSON result`);
}

function takeValue(argv, index, flag) {
  const val = argv[index];
  if (val === undefined || val.startsWith('--')) {
    throw new ValidationError(`参数 ${flag} 缺少值`);
  }
  return val;
}

function parseScopePair(raw) {
  const eq = raw.indexOf('=');
  if (eq <= 0 || eq === raw.length - 1) {
    throw new ValidationError(`--scope 格式无效（期望 key=value）：${raw}`);
  }
  return [raw.slice(0, eq).trim(), raw.slice(eq + 1).trim()];
}

function parseFlags(argv) {
  const opts = {
    specPath: '',
    releaseRepo: '',
    indexRepo: '',
    indexBranch: '',
    indexFile: '',
    indexMode: '',
    id: '',
    version: '',
    arrayField: '',
    objectField: '',
    idField: '',
    versionField: '',
    versionsField: '',
    historyField: '',
    scopeFields: {},
    previousVersions: [],
    dryRun: false,
    force: false,
    skipRemoteVerify: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--spec':
        opts.specPath = takeValue(argv, ++i, '--spec');
        break;
      case '--release-repo':
        opts.releaseRepo = takeValue(argv, ++i, '--release-repo');
        break;
      case '--index-repo':
        opts.indexRepo = takeValue(argv, ++i, '--index-repo');
        break;
      case '--index-branch':
        opts.indexBranch = takeValue(argv, ++i, '--index-branch');
        break;
      case '--index-file':
        opts.indexFile = takeValue(argv, ++i, '--index-file');
        break;
      case '--index-mode':
        opts.indexMode = takeValue(argv, ++i, '--index-mode');
        break;
      case '--id':
        opts.id = takeValue(argv, ++i, '--id');
        break;
      case '--version':
        opts.version = takeValue(argv, ++i, '--version');
        break;
      case '--array-field':
        opts.arrayField = takeValue(argv, ++i, '--array-field');
        break;
      case '--object-field':
        opts.objectField = takeValue(argv, ++i, '--object-field');
        break;
      case '--id-field':
        opts.idField = takeValue(argv, ++i, '--id-field');
        break;
      case '--version-field':
        opts.versionField = takeValue(argv, ++i, '--version-field');
        break;
      case '--versions-field':
        opts.versionsField = takeValue(argv, ++i, '--versions-field');
        break;
      case '--history-field':
        opts.historyField = takeValue(argv, ++i, '--history-field');
        break;
      case '--scope': {
        const [k, v] = parseScopePair(takeValue(argv, ++i, '--scope'));
        opts.scopeFields[k] = v;
        break;
      }
      case '--previous-version':
        opts.previousVersions.push(takeValue(argv, ++i, '--previous-version'));
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--force':
        opts.force = true;
        break;
      case '--skip-remote-verify':
        opts.skipRemoteVerify = true;
        break;
      case '--json':
        opts.json = true;
        break;
      default:
        throw new ValidationError(`未知参数：${arg}`);
    }
  }
  return opts;
}

function loadSpecFile(specPath) {
  const resolved = path.resolve(specPath);
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new ValidationError(`读取发布规格文件失败（${resolved}）：${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ValidationError(`解析发布规格 JSON 失败（${resolved}）：${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError(`发布规格文件必须是 JSON 对象：${resolved}`);
  }
  const baseDir = path.dirname(resolved);
  if (Array.isArray(parsed.assets)) {
    parsed.assets = parsed.assets.map((item) =>
      typeof item === 'string' && !path.isAbsolute(item) ? path.resolve(baseDir, item) : item,
    );
  }
  return parsed;
}

async function runInspectIndex(opts, apiClient) {
  if (!opts.indexRepo || !opts.indexFile) {
    throw new ValidationError('inspect-index 必须提供 --index-repo 与 --index-file');
  }
  const branch = opts.indexBranch || 'main';
  const file = await apiClient.getRepoFile(opts.indexRepo, opts.indexFile, branch, {
    allowAnonymous: true,
  });
  if (!file) {
    throw new ValidationError(`远端索引文件不存在：${opts.indexRepo}@${branch}:${opts.indexFile}`);
  }
  return JSON.parse(file.content);
}

async function runVerifyRemote(opts, apiClient) {
  const spec = opts.specPath ? loadSpecFile(opts.specPath) : null;
  const specIndex = spec?.index && typeof spec.index === 'object' ? spec.index : {};

  const releaseRepo = opts.releaseRepo || spec?.releaseRepo || '';
  const id = opts.id || spec?.id || '';
  const version = opts.version || spec?.version || '';
  const mergedScope = {
    ...(specIndex.scopeFields || {}),
    ...opts.scopeFields,
  };
  const index = {
    ...specIndex,
    mode: opts.indexMode || specIndex.mode || '',
    repo: opts.indexRepo || specIndex.repo || '',
    branch: opts.indexBranch || specIndex.branch || 'main',
    file: opts.indexFile || specIndex.file || '',
    ...(opts.arrayField ? { arrayField: opts.arrayField } : {}),
    ...(opts.objectField ? { objectField: opts.objectField } : {}),
    ...(opts.idField ? { idField: opts.idField } : {}),
    ...(opts.versionField ? { versionField: opts.versionField } : {}),
    ...(opts.versionsField ? { versionsField: opts.versionsField } : {}),
    ...(opts.historyField ? { historyField: opts.historyField } : {}),
    ...(Object.keys(mergedScope).length > 0 ? { scopeFields: mergedScope } : {}),
  };

  if (!releaseRepo || !id || !version || !index.mode || !index.file) {
    throw new ValidationError(
      'verify-remote 必须提供 --spec 或完整的 --release-repo、--index-repo、--index-file、--index-mode、--id、--version',
    );
  }

  const assets = [];
  let tag = '';
  if (Array.isArray(spec?.assets)) {
    tag = spec.tagOverride?.trim() || (spec.tagTemplate ? renderTag(spec.tagTemplate, id, version) : '');
    for (const item of spec.assets) {
      if (typeof item === 'string') {
        if (!tag) {
          throw new ValidationError('verify-remote 使用本地资产路径时 spec 必须包含 tagTemplate 或 tagOverride');
        }
        const facts = artifactFacts(item);
        assets.push({
          name: facts.fileName,
          downloadUrl: `https://github.com/${releaseRepo}/releases/download/${tag}/${facts.fileName}`,
          sizeBytes: facts.sizeBytes,
        });
      } else if (item && typeof item === 'object') {
        assets.push(item);
      }
    }
  }

  let expectedEntryUrls;
  if (spec?.entryTemplate && assets.length > 0 && tag) {
    const ctx = {
      id,
      version,
      tag,
      releaseRepo,
      releaseRepoUrl: `https://github.com/${releaseRepo}`,
      releaseUrl: `https://github.com/${releaseRepo}/releases/tag/${tag}`,
      generatedAt: spec.generatedAt || nowRfc3339Utc(),
      assets,
    };
    const renderedEntry = renderEntryTemplate(spec.entryTemplate, ctx);
    const renderedHistoryEntry = spec.historyEntryTemplate
      ? renderEntryTemplate(spec.historyEntryTemplate, ctx)
      : null;
    const urls = [
      ...collectDownloadUrlsFromValue(renderedEntry),
      ...collectDownloadUrlsFromValue(renderedHistoryEntry),
    ].map((entry) => entry.url);
    if (urls.length > 0) {
      expectedEntryUrls = [...new Set(urls)];
    }
  }

  const previousVersions = [
    ...(Array.isArray(spec?.previousVersions) ? spec.previousVersions : []),
    ...opts.previousVersions,
  ];

  return verifyRemoteIndex(apiClient, {
    releaseRepo,
    index,
    id,
    version,
    assets,
    expectedEntryUrls,
    previousVersions,
    allowAnonymous: true,
  });
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '-h' || command === '--help') {
    printUsage();
    return;
  }

  const opts = parseFlags(rest);
  if (opts.help) {
    printUsage();
    return;
  }

  const apiClient = new GitHubApiClient();
  let result;
  switch (command) {
    case 'publish': {
      if (!opts.specPath) {
        throw new ValidationError('publish 必须提供 --spec <file>');
      }
      const spec = loadSpecFile(opts.specPath);
      if (opts.dryRun) spec.dryRun = true;
      if (opts.force) spec.force = true;
      if (opts.skipRemoteVerify) spec.skipRemoteVerify = true;
      result = await publishRelease(apiClient, spec);
      break;
    }
    case 'inspect-index':
      result = await runInspectIndex(opts, apiClient);
      break;
    case 'verify-remote':
      result = await runVerifyRemote(opts, apiClient);
      break;
    default:
      throw new ValidationError(`未知命令：${command}`);
  }

  if (opts.json || command === 'inspect-index') {
    console.log(JSON.stringify(result, null, 2));
  } else if (command === 'verify-remote') {
    console.log(
      `[VERIFIED] ${result.id} v${result.version} | index: ${result.indexRepo}@${result.indexBranch}:${result.indexFile}` +
        ` | assets: ${result.verifiedAssets.length} | history preserved: ${result.verifiedHistoricalVersions.length}`,
    );
  } else {
    const mode = result.dryRun ? 'DRY-RUN' : 'LIVE';
    console.log(
      `[${mode}] ${result.id} v${result.version} (${result.tag}) -> ${result.releaseRepo}` +
        (result.indexRepo ? ` | index: ${result.indexRepo}/${result.indexPath} (${result.versionPolicy?.status})` : ''),
    );
  }
}

main().catch((err) => {
  const code = err?.code ? `[${err.code}] ` : '';
  console.error(`ERROR: ${code}${err?.message || String(err)}`);
  process.exit(1);
});
