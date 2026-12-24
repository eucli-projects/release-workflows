import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCliEntryTemplates,
  discoverPlatformInputsFromDir,
  loadCliManifest,
  packCliBundle,
  parseCliManifest,
  verifyCliBundle,
} from '../lib/channels/cli.mjs';

function makeSampleCliRepo(dir) {
  fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.2.3"\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  fs.writeFileSync(
    path.join(dir, 'eucli-cli.json'),
    JSON.stringify({
      id: 'demo-cli',
      name: 'demo-cli',
      description: 'Demo CLI tool',
      versionSource: 'Cargo.toml',
      package: {
        windowsExecutable: 'demo.exe',
        linuxExecutable: 'demo',
        include: ['README.md'],
      },
      verify: {
        skipVersionProbe: true,
      },
    }),
  );
}

test('parseCliManifest enforces strict whitelist and executable rules', () => {
  assert.throws(
    () =>
      parseCliManifest({
        id: 'demo',
        description: 'd',
        versionSource: 'Cargo.toml',
        package: { windowsExecutable: 'demo.exe' },
        unknownField: true,
      }),
    /不支持的字段/,
  );
  assert.throws(
    () =>
      parseCliManifest({
        id: 'demo',
        description: 'd',
        versionSource: 'Cargo.toml',
        package: { windowsExecutable: 'bin/demo.exe' },
      }),
    /单段文件名/,
  );
});

test('packCliBundle and verifyCliBundle handle 3 platforms, checksum tamper, and artifact discovery', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-cli-'));
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    makeSampleCliRepo(repo);

    const artifacts = path.join(dir, 'artifacts');
    fs.mkdirSync(path.join(artifacts, 'cli-windows-x86_64'), { recursive: true });
    fs.mkdirSync(path.join(artifacts, 'cli-linux-x86_64'), { recursive: true });
    fs.mkdirSync(path.join(artifacts, 'cli-linux-aarch64'), { recursive: true });
    fs.writeFileSync(path.join(artifacts, 'cli-windows-x86_64', 'demo.exe'), 'MZ-win');
    fs.writeFileSync(path.join(artifacts, 'cli-linux-x86_64', 'demo'), '\x7fELF-x64');
    fs.writeFileSync(path.join(artifacts, 'cli-linux-aarch64', 'demo'), '\x7fELF-arm64');

    const { facts } = loadCliManifest(repo);
    const inputs = discoverPlatformInputsFromDir(artifacts);
    assert.equal(inputs.length, 3);

    const outDir = path.join(dir, 'bundle');
    const packed = packCliBundle(repo, facts, inputs, outDir);
    assert.equal(packed.platforms.length, 3);
    assert.equal(packed.orderedAssetPaths.length, 7);
    assert.equal(packed.platforms[0].archive.fileName, 'demo-cli-v0.2.3-windows-x86_64.zip');
    assert.equal(packed.platforms[1].archive.fileName, 'demo-cli-v0.2.3-linux-x86_64.tar.gz');
    assert.equal(packed.platforms[2].executable.fileName, 'demo-linux-aarch64');

    const verified = verifyCliBundle(repo, facts, outDir);
    assert.equal(verified.checks.length, 4);
    assert.ok(verified.checks.every((c) => c.ok));

    const { entryTemplate, historyEntryTemplate } = buildCliEntryTemplates(facts);
    assert.equal(entryTemplate.name, 'demo-cli v{{version}}');
    assert.deepEqual(Object.keys(historyEntryTemplate), ['version', 'tag', 'updatedAt', 'assets']);

    // Tamper standalone binary -> must fail offline verification.
    fs.writeFileSync(packed.platforms[0].executable.path, 'MZ-tampered');
    assert.throws(() => verifyCliBundle(repo, facts, outDir), /内容不一致/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
