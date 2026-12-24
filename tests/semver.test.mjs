import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  compareSemverStrict,
  containsVersionToken,
  isSafeId,
  normalizeRelativePath,
  normalizeSingleFilename,
  parseGitHubOwnerRepo,
  parseSemverStrict,
  readVersionSource,
} from '../lib/core/semver.mjs';

test('isSafeId and parseSemverStrict enforce strict formats', () => {
  assert.equal(isSafeId('eucli-cf_2'), true);
  assert.equal(isSafeId(''), false);
  assert.equal(isSafeId('a/b'), false);
  assert.equal(isSafeId('a b'), false);

  assert.equal(parseSemverStrict(' 1.2.3 '), '1.2.3');
  assert.equal(parseSemverStrict('0.10.0'), '0.10.0');
  assert.equal(parseSemverStrict('1.2'), null);
  assert.equal(parseSemverStrict('v1.2.3'), null);
  assert.equal(parseSemverStrict('01.2.3'), null);
  assert.equal(parseSemverStrict('1.2.03'), null);
});

test('compareSemverStrict compares numerically', () => {
  assert.equal(compareSemverStrict('1.10.0', '1.9.9'), 1);
  assert.equal(compareSemverStrict('1.2.3', '1.2.3'), 0);
  assert.equal(compareSemverStrict('0.1.9', '0.2.0'), -1);
  assert.throws(() => compareSemverStrict('1.2', '1.2.3'), /x\.y\.z/);
});

test('relative path and single filename guards reject unsafe inputs', () => {
  assert.equal(normalizeRelativePath('bin\\app.exe', 'exe'), 'bin/app.exe');
  assert.throws(() => normalizeRelativePath('', 'exe'), /不能为空/);
  assert.throws(() => normalizeRelativePath('/abs/path', 'exe'), /绝对路径/);
  assert.throws(() => normalizeRelativePath('C:/win/path', 'exe'), /绝对路径/);
  assert.throws(() => normalizeRelativePath('../escape.exe', 'exe'), /不安全/);
  assert.throws(() => normalizeRelativePath('a//b', 'exe'), /不安全/);

  assert.equal(normalizeSingleFilename('edm.exe', 'exe'), 'edm.exe');
  assert.throws(() => normalizeSingleFilename('bin/edm.exe', 'exe'), /单段文件名/);
});

test('parseGitHubOwnerRepo supports slug, HTTPS, SSH, and rejects non-GitHub', () => {
  assert.equal(parseGitHubOwnerRepo('noelle-silva/eucli-doc-manager'), 'noelle-silva/eucli-doc-manager');
  assert.equal(parseGitHubOwnerRepo('https://github.com/noelle-silva/eucli-doc-manager.git'), 'noelle-silva/eucli-doc-manager');
  assert.equal(parseGitHubOwnerRepo('git@github.com:noelle-silva/eucli-doc-manager.git'), 'noelle-silva/eucli-doc-manager');
  assert.equal(parseGitHubOwnerRepo('ssh://git@github.com/noelle-silva/eucli-doc-manager'), 'noelle-silva/eucli-doc-manager');

  for (const bad of ['', 'only-owner', 'owner/repo/extra', 'https://gitlab.com/a/b.git', '-bad/repo']) {
    assert.throws(() => parseGitHubOwnerRepo(bad));
  }
});

test('readVersionSource supports JSON, Cargo.toml [package], root TOML, and rejects invalid', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ver-'));
  try {
    fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ version: '0.5.1' }));
    assert.equal(readVersionSource(dir, 'release.json'), '0.5.1');

    fs.writeFileSync(
      path.join(dir, 'Cargo.toml'),
      '[workspace]\n# version = "9.9.9"\n[package]\nname = "demo"\nversion = "1.2.3" # inline comment\n[dependencies]\nfoo = "0.1"\n',
    );
    assert.equal(readVersionSource(dir, 'Cargo.toml'), '1.2.3');

    fs.writeFileSync(path.join(dir, 'ver.toml'), "version = '2.0.0'\n");
    assert.equal(readVersionSource(dir, 'ver.toml'), '2.0.0');

    fs.writeFileSync(path.join(dir, 'ver.txt'), '1.0.0');
    assert.throws(() => readVersionSource(dir, 'ver.txt'), /\.json 或 \.toml/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('containsVersionToken enforces digit and dot boundaries', () => {
  assert.equal(containsVersionToken('edm 0.3.1\n', '0.3.1'), true);
  assert.equal(containsVersionToken('v0.3.1', '0.3.1'), true);
  assert.equal(containsVersionToken('edm 0.3.10', '0.3.1'), false);
  assert.equal(containsVersionToken('edm 10.3.1', '0.3.1'), false);
  assert.equal(containsVersionToken('edm 0.3.1.2', '0.3.1'), false);
});
