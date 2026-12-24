#!/usr/bin/env node
/**
 * Thin CLI entrypoint for `@eucli-projects/release-workflows`.
 * Works identically inside GitHub Actions reusable workflows and optional local runs.
 */
import { runBoxArtifactRelease } from '../lib/channels/box-artifact.mjs';
import { runCliRelease } from '../lib/channels/cli.mjs';
import { runCpPluginRelease } from '../lib/channels/cp-plugin.mjs';
import { runCpServerRelease } from '../lib/channels/cp-server.mjs';
import { runFwAppRelease } from '../lib/channels/fw-app.mjs';
import { runFwHostRelease } from '../lib/channels/fw-host.mjs';
import { ValidationError } from '../lib/core/errors.mjs';
import { GitHubApiClient } from '../lib/core/github-api.mjs';

function printUsage() {
  console.log(`Usage:
  node bin/release.mjs <command> [options]

Commands:
  cli            Package, verify, and publish an Eucli CLI (1-3 platforms)
  fw-app         Package, verify, and publish a FastWindow App
  fw-host        Verify and publish the FastWindow Desktop Host MSI
  box-artifact   Build, package, verify, and publish a Box AI tool, system plugin, or provider plugin
  cp-plugin      Build, package, verify, and publish a Compute Pilot plugin
  cp-server      Build, probe, and publish Compute Pilot microkernel server (compute-pilotd)
  inspect-index  Fetch and print a remote static JSON index file

Common Options:
  --repo <dir>           Source repository directory (default: .)
  --release-repo <slug>  Override GitHub release repository (owner/repo)
  --index-repo <slug>    Override pure index repository (owner/repo)
  --index-branch <name>  Override index branch (default: main)
  --index-file <path>    Override index file path
  --providers-dir <dir>  Pre-assembled bundled providers directory (box-artifact)
  --msi <path>           Prebuilt host MSI installer path (fw-host)
  --no-index             Skip index preflight and update
  --dry-run              Build, verify, and preview index without mutating GitHub
  --force                Overwrite existing release assets & same-version index snapshot
  --json                 Print machine-readable JSON result`);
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
    repoDir: '.',
    releaseRepo: '',
    indexRepo: '',
    indexBranch: '',
    indexFile: '',
    manifestPath: '',
    artifactsDir: '',
    platforms: [],
    appDir: '.',
    rawZip: '',
    msiPath: '',
    artifactDir: '',
    providersDir: '',
    kind: '',
    id: '',
    skipVersionProbe: false,
    skipProbe: false,
    noIndex: false,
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
      case '--repo':
        opts.repoDir = takeValue(argv, ++i, '--repo');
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
      case '--manifest':
        opts.manifestPath = takeValue(argv, ++i, '--manifest');
        break;
      case '--artifacts-dir':
        opts.artifactsDir = takeValue(argv, ++i, '--artifacts-dir');
        break;
      case '--platform': {
        const pair = takeValue(argv, ++i, '--platform');
        const eq = pair.indexOf('=');
        if (eq <= 0 || eq === pair.length - 1) {
          throw new ValidationError(`--platform 格式无效（期望 <platform>=<path>）：${pair}`);
        }
        opts.platforms.push({
          platform: pair.slice(0, eq),
          inputPath: pair.slice(eq + 1),
        });
        break;
      }
      case '--app-dir':
        opts.appDir = takeValue(argv, ++i, '--app-dir');
        break;
      case '--raw-zip':
        opts.rawZip = takeValue(argv, ++i, '--raw-zip');
        break;
      case '--msi':
        opts.msiPath = takeValue(argv, ++i, '--msi');
        break;
      case '--artifact-dir':
        opts.artifactDir = takeValue(argv, ++i, '--artifact-dir');
        break;
      case '--providers-dir':
        opts.providersDir = takeValue(argv, ++i, '--providers-dir');
        break;
      case '--kind':
        opts.kind = takeValue(argv, ++i, '--kind');
        break;
      case '--id':
        opts.id = takeValue(argv, ++i, '--id');
        break;
      case '--skip-version-probe':
        opts.skipVersionProbe = true;
        break;
      case '--skip-probe':
        opts.skipProbe = true;
        break;
      case '--no-index':
        opts.noIndex = true;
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
    case 'cli':
      result = await runCliRelease(opts, apiClient);
      break;
    case 'fw-app':
      result = await runFwAppRelease(opts, apiClient);
      break;
    case 'fw-host':
      result = await runFwHostRelease(opts, apiClient);
      break;
    case 'box-artifact':
      if (!opts.kind || !opts.id) {
        throw new ValidationError('box-artifact 必须提供 --kind (tool|plugin) 与 --id <artifact-id>');
      }
      result = await runBoxArtifactRelease(opts, apiClient);
      break;
    case 'cp-plugin':
      if (!opts.id) {
        throw new ValidationError('cp-plugin 必须提供 --id <plugin-id>');
      }
      result = await runCpPluginRelease(opts, apiClient);
      break;
    case 'cp-server':
      result = await runCpServerRelease(opts, apiClient);
      break;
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
      `[${mode}] ${result.channel} ${result.id} v${result.version} (${result.tag}) -> ${result.releaseRepo}` +
        (result.indexRepo ? ` | index: ${result.indexRepo}/${result.indexPath} (${result.versionPolicy?.status})` : ''),
    );
  }
}

main().catch((err) => {
  const code = err?.code ? `[${err.code}] ` : '';
  console.error(`ERROR: ${code}${err?.message || String(err)}`);
  process.exit(1);
});
