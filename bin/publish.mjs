#!/usr/bin/env node
/**
 * Pure generic release core CLI.
 * Executes atomic GitHub Release asset uploads and static JSON index updates
 * from a declarative JSON publish spec, or inspects a remote static JSON index.
 */
import fs from 'node:fs';
import path from 'node:path';
import { GitHubApiClient, ValidationError, publishRelease } from '../lib/index.mjs';

function printUsage() {
  console.log(`Usage:
  node bin/publish.mjs <command> [options]

Commands:
  publish        Execute an atomic Release + static JSON index transaction from a JSON spec file
  inspect-index  Fetch and print a remote static JSON index file

Options (publish):
  --spec <file>          Path to JSON publish specification file
  --dry-run              Verify and preview index update without mutating GitHub
  --force                Overwrite existing release assets & same-version index snapshot
  --json                 Print machine-readable JSON result

Options (inspect-index):
  --index-repo <slug>    Target index repository (owner/repo)
  --index-file <path>    Index file path inside the repository
  --index-branch <name>  Branch name (default: main)`);
}

function takeValue(argv, index, flag) {
  const val = argv[index];
  if (val === undefined || val.startsWith('--')) {
    throw new ValidationError(`参数 ${flag} 缺少值`);
  }
  return val;
}

function parseFlags(argv) {
  const opts = {
    specPath: '',
    indexRepo: '',
    indexBranch: 'main',
    indexFile: '',
    dryRun: false,
    force: false,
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
      case '--index-repo':
        opts.indexRepo = takeValue(argv, ++i, '--index-repo');
        break;
      case '--index-branch':
        opts.indexBranch = takeValue(argv, ++i, '--index-branch');
        break;
      case '--index-file':
        opts.indexFile = takeValue(argv, ++i, '--index-file');
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--force':
        opts.force = true;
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
      result = await publishRelease(apiClient, spec);
      break;
    }
    case 'inspect-index':
      result = await runInspectIndex(opts, apiClient);
      break;
    default:
      throw new ValidationError(`未知命令：${command}`);
  }

  if (opts.json || command === 'inspect-index') {
    console.log(JSON.stringify(result, null, 2));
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
