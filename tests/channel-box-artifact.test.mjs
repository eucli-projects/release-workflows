import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildBoxVersionEntryTemplate,
  packAndVerifyBoxArtifact,
} from '../lib/channels/box-artifact.mjs';

const fakeGitState = {
  repository: 'https://github.com/noelle-silva/eucli-box-ai-tools',
  commit: 'a'.repeat(40),
  commitTime: '2026-12-24T00:00:00.000Z',
  recorded: true,
};

test('box-artifact tool packaging preserves dataVersion in release-product.json but OMITS it from index entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-box-tool-'));
  try {
    const repo = path.join(dir, 'repo');
    const toolDir = path.join(repo, 'tools', 'web_search');
    fs.mkdirSync(toolDir, { recursive: true });
    fs.writeFileSync(
      path.join(toolDir, 'tool.json'),
      JSON.stringify({
        id: 'web_search',
        version: '0.3.0',
        dataVersion: '1',
        eucliBoxCompatibility: { minimumVersion: '0.1.0', maximumVersionExclusive: '0.2.0' },
        capabilities: [{ id: 'search', access: 'network', name: 'Web Search' }],
      }),
    );
    fs.writeFileSync(path.join(toolDir, 'README.md'), '# Web Search\n');
    fs.writeFileSync(
      path.join(toolDir, 'changelog.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [{ version: '0.3.0', date: '2026-12-23', changes: ['Initial standalone release'] }],
      }),
    );

    const fakeBin = path.join(dir, 'web_search.exe');
    fs.writeFileSync(fakeBin, 'MZ-fake-go-bin');

    const packed = packAndVerifyBoxArtifact({
      repoDir: repo,
      kind: 'tool',
      id: 'web_search',
      releaseRepo: 'noelle-silva/eucli-box-ai-tools',
      gitState: fakeGitState,
      outDir: path.join(dir, 'out'),
      prebuiltBinPath: fakeBin,
    });

    assert.equal(packed.archiveName, 'tool-web_search_0.3.0_windows-x64.zip');
    assert.equal(packed.productRecord.dataVersion, '1');

    const indexEntry = buildBoxVersionEntryTemplate({
      kind: 'tool',
      manifest: packed.manifest,
      gitState: fakeGitState,
      releaseNotes: packed.releaseNotes,
    });
    // CRITICAL INVARIANT: eucli-box DecodeIndex rejects `dataVersion` on IndexVersion!
    assert.equal(Object.prototype.hasOwnProperty.call(indexEntry, 'dataVersion'), false);
    assert.equal(indexEntry.capabilities.length, 1);
    assert.equal(indexEntry.packages[0].releaseTag, '{{tag}}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('box-artifact system plugin packaging validates manifest and builds clean plugin entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-box-plug-'));
  try {
    const repo = path.join(dir, 'repo');
    const pluginDir = path.join(repo, 'system-plugins', 'weather-plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'manifest.json'),
      JSON.stringify({
        id: 'weather-plugin',
        version: '0.2.0',
        eucliBoxCompatibility: { minimumVersion: '0.1.0', maximumVersionExclusive: '0.2.0' },
      }),
    );
    fs.writeFileSync(path.join(pluginDir, 'config.json'), '{}');
    fs.writeFileSync(path.join(pluginDir, 'README.md'), '# Weather\n');
    fs.writeFileSync(
      path.join(pluginDir, 'changelog.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [{ version: '0.2.0', date: '2026-12-24', changes: ['Cloud release support'] }],
      }),
    );

    const fakeBin = path.join(dir, 'weather-plugin.exe');
    fs.writeFileSync(fakeBin, 'MZ-fake-plugin');

    const packed = packAndVerifyBoxArtifact({
      repoDir: repo,
      kind: 'plugin',
      id: 'weather-plugin',
      releaseRepo: 'noelle-silva/eucli-box-system-plugins',
      gitState: { ...fakeGitState, repository: 'https://github.com/noelle-silva/eucli-box-system-plugins' },
      outDir: path.join(dir, 'out'),
      prebuiltBinPath: fakeBin,
    });

    assert.equal(packed.archiveName, 'plugin-weather-plugin_0.2.0_windows-x64.zip');
    const entry = buildBoxVersionEntryTemplate({
      kind: 'plugin',
      manifest: packed.manifest,
      gitState: fakeGitState,
      releaseNotes: packed.releaseNotes,
    });
    assert.equal(entry.capabilities, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(entry, 'dataVersion'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('box-artifact provider plugin packaging validates manifest and builds clean provider-plugin entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-box-pplug-'));
  try {
    const repo = path.join(dir, 'repo');
    const pluginDir = path.join(repo, 'provider-plugins', 'workbuddy');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'manifest.json'),
      JSON.stringify({
        id: 'workbuddy',
        version: '0.1.0',
        eucliBoxCompatibility: { minimumVersion: '0.1.41', maximumVersionExclusive: '0.2.0' },
      }),
    );
    fs.writeFileSync(path.join(pluginDir, 'config.json'), '{}');
    fs.writeFileSync(path.join(pluginDir, 'README.md'), '# WorkBuddy\n');
    fs.writeFileSync(
      path.join(pluginDir, 'changelog.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [{ version: '0.1.0', date: '2026-12-24', changes: ['Initial provider plugin release'] }],
      }),
    );

    const fakeBin = path.join(dir, 'workbuddy.exe');
    fs.writeFileSync(fakeBin, 'MZ-fake-provider-plugin');

    const packed = packAndVerifyBoxArtifact({
      repoDir: repo,
      kind: 'provider-plugin',
      id: 'workbuddy',
      releaseRepo: 'eucli-projects/eucli-box-provider-plugins',
      gitState: { ...fakeGitState, repository: 'https://github.com/eucli-projects/eucli-box-provider-plugins' },
      outDir: path.join(dir, 'out'),
      prebuiltBinPath: fakeBin,
    });

    assert.equal(packed.archiveName, 'provider-plugin-workbuddy_0.1.0_windows-x64.zip');
    assert.deepEqual(packed.productRecord.artifact, { kind: 'provider-plugin', id: 'workbuddy' });
    const entry = buildBoxVersionEntryTemplate({
      kind: 'provider-plugin',
      manifest: packed.manifest,
      gitState: fakeGitState,
      releaseNotes: packed.releaseNotes,
    });
    assert.equal(entry.capabilities, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(entry, 'dataVersion'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('box-artifact bundled-provider guard fails fast when bundled executable is missing and passes with --providers-dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-box-bundled-'));
  try {
    const repo = path.join(dir, 'repo');
    const toolDir = path.join(repo, 'tools', 'shell_command');
    fs.mkdirSync(toolDir, { recursive: true });
    fs.writeFileSync(
      path.join(toolDir, 'tool.json'),
      JSON.stringify({
        id: 'shell_command',
        version: '0.3.0',
        eucliBoxCompatibility: { minimumVersion: '0.1.0', maximumVersionExclusive: '0.2.0' },
        capabilities: [{ id: 'exec', access: 'shell', name: 'Shell' }],
      }),
    );
    fs.writeFileSync(
      path.join(toolDir, 'config.json'),
      JSON.stringify({
        defaultProvider: 'git-bash',
        providers: [
          {
            id: 'git-bash',
            mode: 'bundled',
            enabled: true,
            executables: [{ goos: 'windows', goarch: 'amd64', path: 'providers/git-bash/bin/bash.exe' }],
          },
          {
            id: 'powershell',
            mode: 'bundled',
            enabled: true,
            executables: [{ goos: 'windows', goarch: 'amd64', path: 'providers/powershell/pwsh.exe' }],
          },
        ],
      }),
    );
    fs.writeFileSync(path.join(toolDir, 'README.md'), '# Shell\n');
    fs.writeFileSync(
      path.join(toolDir, 'changelog.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [{ version: '0.3.0', date: '2026-12-24', changes: ['Bundled guard'] }],
      }),
    );

    const fakeBin = path.join(dir, 'shell_command.exe');
    const fakeAnalyzer = path.join(dir, 'command-analyzer.exe');
    fs.writeFileSync(fakeBin, 'MZ-fake-shell-tool');
    fs.writeFileSync(fakeAnalyzer, 'MZ-fake-analyzer');

    // Without providersDir -> MUST fail fast!
    assert.throws(
      () =>
        packAndVerifyBoxArtifact({
          repoDir: repo,
          kind: 'tool',
          id: 'shell_command',
          releaseRepo: 'eucli-projects/eucli-box-ai-tools',
          gitState: fakeGitState,
          outDir: path.join(dir, 'out-fail'),
          prebuiltBinPath: fakeBin,
          prebuiltAnalyzerPath: fakeAnalyzer,
        }),
      /缺少|缺失/,
    );

    // Prepare external providersDir with declared bundled executables -> MUST pass and verify zip entries!
    const providersDir = path.join(dir, 'prepared-providers');
    fs.mkdirSync(path.join(providersDir, 'git-bash', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(providersDir, 'powershell'), { recursive: true });
    fs.writeFileSync(path.join(providersDir, 'git-bash', 'bin', 'bash.exe'), 'MZ-fake-bash');
    fs.writeFileSync(path.join(providersDir, 'powershell', 'pwsh.exe'), 'MZ-fake-pwsh');

    const packed = packAndVerifyBoxArtifact({
      repoDir: repo,
      kind: 'tool',
      id: 'shell_command',
      releaseRepo: 'eucli-projects/eucli-box-ai-tools',
      gitState: fakeGitState,
      outDir: path.join(dir, 'out-ok'),
      prebuiltBinPath: fakeBin,
      prebuiltAnalyzerPath: fakeAnalyzer,
      providersDir,
    });

    const entryNames = packed.verified.entries.map((e) => (typeof e === 'string' ? e : e.name));
    assert.ok(entryNames.includes('providers/git-bash/bin/bash.exe'));
    assert.ok(entryNames.includes('providers/powershell/pwsh.exe'));
    assert.ok(entryNames.includes('analyzer/command-analyzer.exe'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
