import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCatalogIcon,
  buildFwEntryTemplates,
  loadFwManifest,
  packFwStorePackage,
  parseFwManifest,
  verifyFwStorePackage,
} from '../lib/channels/fw-app.mjs';
import { packZipDir } from '../lib/core/zip.mjs';

function makeFwFixture(dir, { includeDataDir = false, exemptions = null } = {}) {
  const appDir = path.join(dir, 'app');
  const protoDir = path.join(appDir, '.fast-window-dev-protocol');
  fs.mkdirSync(path.join(protoDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'release.json'), JSON.stringify({ version: '2.3.4' }));
  fs.writeFileSync(
    path.join(protoDir, 'assets', 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  );
  const manifest = {
    type: 'service-app',
    id: 'sample-app',
    name: 'Sample App',
    description: '样例应用',
    versionSource: 'release.json',
    package: {
      windowsExecutable: 'sample-app.exe',
      icon: '.fast-window-dev-protocol/assets/icon.svg',
    },
    service: {
      ready: { type: 'log', match: 'is ready', timeoutSeconds: 30 },
      stop: { type: 'terminate' },
    },
    commands: [{ id: 'open', title: '打开' }],
    ...(exemptions ? { reservedNameExemptions: exemptions } : {}),
  };
  fs.writeFileSync(path.join(protoDir, 'fw-app.json'), JSON.stringify(manifest, null, 2));

  const rawStage = path.join(dir, 'raw-stage');
  fs.mkdirSync(rawStage, { recursive: true });
  fs.writeFileSync(path.join(rawStage, 'sample-app.exe'), 'MZ-exe');
  if (includeDataDir) {
    fs.mkdirSync(path.join(rawStage, 'data'), { recursive: true });
    fs.writeFileSync(path.join(rawStage, 'data', 'asset.dat'), 'x');
  }
  const rawZip = path.join(dir, 'sample-app_2.3.4_windows-x64.zip');
  packZipDir(rawStage, rawZip);
  return { appDir, rawZip };
}

test('parseFwManifest enforces strict whitelist and desktop/service coupling', () => {
  assert.throws(
    () =>
      parseFwManifest({
        type: 'desktop-app',
        id: 'a',
        name: 'A',
        description: 'D',
        versionSource: 'release.json',
        package: { windowsExecutable: 'a.exe', icon: 'icon.svg' },
        service: { ready: { type: 'log', match: 'ok' }, stop: { type: 'terminate' } },
      }),
    /不允许携带 service 段/,
  );
  assert.throws(
    () =>
      parseFwManifest({
        type: 'desktop-app',
        id: 'a',
        name: 'A',
        description: 'D',
        versionSource: 'release.json',
        package: { windowsExecutable: 'a.exe', icon: 'icon.svg' },
        legacyKey: 1,
      }),
    /不支持的字段/,
  );
});

test('packFwStorePackage + verifyFwStorePackage + reserved data exemptions + slim history', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-fw-'));
  try {
    const { appDir, rawZip } = makeFwFixture(dir);
    const { facts } = loadFwManifest(appDir);
    const outDir = path.join(dir, 'out');
    const packed = packFwStorePackage(appDir, facts, rawZip, outDir);
    const verified = verifyFwStorePackage(appDir, facts, packed.artifact.path);
    assert.equal(verified.appId, 'sample-app');
    assert.equal(verified.version, '2.3.4');
    assert.equal(verified.checks.length, 4);

    const icon = buildCatalogIcon(appDir, facts.icon);
    assert.equal(icon.type, 'data');
    assert.ok(icon.dataUrl.startsWith('data:image/svg+xml;base64,'));

    const { entryTemplate, historyEntryTemplate } = buildFwEntryTemplates(facts, verified.version, icon);
    assert.equal(entryTemplate.platforms.windows.sizeBytes, '{{sizeBytes}}');
    // Slim history must NOT duplicate base64 icon!
    assert.equal(historyEntryTemplate.icon, undefined);

    // Reserved data/ directory rejected unless exempted.
    const blockedDir = path.join(dir, 'blocked');
    const blocked = makeFwFixture(blockedDir, { includeDataDir: true });
    const blockedFacts = loadFwManifest(blocked.appDir).facts;
    const blockedPacked = packFwStorePackage(blocked.appDir, blockedFacts, blocked.rawZip, path.join(blockedDir, 'out'));
    assert.throws(
      () => verifyFwStorePackage(blocked.appDir, blockedFacts, blockedPacked.artifact.path),
      /保留数据目录/,
    );

    const allowedDir = path.join(dir, 'allowed');
    const allowed = makeFwFixture(allowedDir, {
      includeDataDir: true,
      exemptions: [{ name: 'data', reason: 'Flutter runtime resources' }],
    });
    const allowedFacts = loadFwManifest(allowed.appDir).facts;
    const allowedPacked = packFwStorePackage(allowed.appDir, allowedFacts, allowed.rawZip, path.join(allowedDir, 'out'));
    assert.equal(verifyFwStorePackage(allowed.appDir, allowedFacts, allowedPacked.artifact.path).appId, 'sample-app');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
