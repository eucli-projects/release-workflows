import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateVersionPolicy,
  renderEntryTemplate,
  upsertAggregateArrayIndex,
  upsertAggregateHistoryIndex,
  upsertTopLevelObjectIndex,
} from '../lib/core/index-engine.mjs';

const sampleCtx = {
  id: 'eucli-doc-manager',
  version: '0.3.2',
  tag: 'eucli-doc-manager-v0.3.2',
  releaseRepo: 'noelle-silva/eucli-doc-manager',
  releaseRepoUrl: 'https://github.com/noelle-silva/eucli-doc-manager',
  releaseUrl: 'https://github.com/noelle-silva/eucli-doc-manager/releases/tag/eucli-doc-manager-v0.3.2',
  generatedAt: '2026-12-24T00:00:00.000Z',
  assets: [
    {
      name: 'eucli-doc-manager-v0.3.2-windows-x86_64.zip',
      downloadUrl: 'https://github.com/noelle-silva/eucli-doc-manager/releases/download/eucli-doc-manager-v0.3.2/eucli-doc-manager-v0.3.2-windows-x86_64.zip',
      sha256: 'a'.repeat(64),
      sizeBytes: 12345,
    },
    {
      name: 'SHA256SUMS.txt',
      downloadUrl: 'https://github.com/noelle-silva/eucli-doc-manager/releases/download/eucli-doc-manager-v0.3.2/SHA256SUMS.txt',
      sha256: 'b'.repeat(64),
      sizeBytes: 120,
    },
  ],
};

test('renderEntryTemplate substitutes numbers, arrays, and indexed asset fields', () => {
  const rendered = renderEntryTemplate(
    {
      id: '{{id}}',
      size: '{{sizeBytes}}',
      secondSize: '{{assets[1].sizeBytes}}',
      firstUrl: '{{assets[0].downloadUrl}}',
      repoUrl: '{{releaseRepoUrl}}',
      assets: '{{assets}}',
    },
    sampleCtx,
  );
  assert.equal(rendered.id, 'eucli-doc-manager');
  assert.equal(rendered.size, 12345);
  assert.equal(rendered.secondSize, 120);
  assert.equal(rendered.firstUrl, sampleCtx.assets[0].downloadUrl);
  assert.equal(rendered.repoUrl, 'https://github.com/noelle-silva/eucli-doc-manager');
  assert.equal(rendered.assets.length, 2);
});

test('evaluateVersionPolicy enforces strict monotonic SemVer with clean dry-run and force semantics', () => {
  assert.equal(evaluateVersionPolicy('0.3.2', '0.3.1').status, 'ok');
  assert.throws(() => evaluateVersionPolicy('0.3.0', '0.3.1', { dryRun: true }), /不允许回退/);
  assert.throws(() => evaluateVersionPolicy('0.3.0', '0.3.1', { force: true }), /不允许回退/);
  assert.throws(() => evaluateVersionPolicy('0.3.1', '0.3.1', { dryRun: false, force: false }), /必须严格大于/);
  assert.equal(
    evaluateVersionPolicy('0.3.1', '0.3.1', { dryRun: true, force: false }).status,
    'already-published-dry-run-only',
  );
  assert.equal(
    evaluateVersionPolicy('0.3.1', '0.3.1', { dryRun: false, force: true }).status,
    'force-overwrite',
  );
});

test('upsertAggregateArrayIndex appends slim history and preserves prior versions', () => {
  const existing = {
    catalogVersion: 2,
    generatedAt: '2026-12-01T00:00:00.000Z',
    apps: [
      {
        id: 'ai-draw',
        name: 'AI Draw',
        version: '0.3.0',
        versions: [{ version: '0.3.0', tag: 'vai-draw-0.3.0' }],
      },
    ],
    plugins: [],
  };
  const target = {
    arrayField: 'apps',
    idField: 'id',
    versionField: 'version',
    sortBy: 'name',
    timestampField: 'generatedAt',
    historyField: 'versions',
    requireExistingIndex: true,
  };
  const { document } = upsertAggregateArrayIndex(existing, target, {
    id: 'ai-draw',
    version: '0.3.1',
    entry: { id: 'ai-draw', name: 'AI Draw', version: '0.3.1' },
    historyEntry: { version: '0.3.1', tag: 'vai-draw-0.3.1' },
    generatedAt: '2026-12-24T00:00:00.000Z',
  });
  assert.equal(document.apps.length, 1);
  assert.equal(document.apps[0].version, '0.3.1');
  assert.deepEqual(
    document.apps[0].versions.map((v) => v.version),
    ['0.3.0', '0.3.1'],
  );

  // Force overwrite replaces matching version without duplicating it.
  const forced = upsertAggregateArrayIndex(document, target, {
    id: 'ai-draw',
    version: '0.3.1',
    entry: { id: 'ai-draw', name: 'AI Draw', version: '0.3.1' },
    historyEntry: { version: '0.3.1', tag: 'vai-draw-0.3.1-fixed' },
    generatedAt: '2026-12-24T01:00:00.000Z',
    force: true,
  });
  assert.equal(forced.document.apps[0].versions.length, 2);
  assert.equal(forced.document.apps[0].versions[1].tag, 'vai-draw-0.3.1-fixed');
});

test('upsertAggregateHistoryIndex scopes by (kind, id) cleanly', () => {
  const existing = {
    schemaVersion: 2,
    updatedAt: '2026-12-01T00:00:00.000Z',
    artifacts: [
      {
        kind: 'tool',
        id: 'weather',
        sourceRepository: 'https://github.com/noelle-silva/eucli-box-ai-tools',
        versions: [{ version: '0.1.0' }],
      },
    ],
  };
  const { document } = upsertAggregateHistoryIndex(
    existing,
    {
      arrayField: 'artifacts',
      scopeFields: { kind: 'plugin' },
      idField: 'id',
      versionsField: 'versions',
      versionField: 'version',
      timestampField: 'updatedAt',
      requireExistingIndex: true,
    },
    {
      id: 'weather',
      version: '0.1.0',
      versionEntry: { version: '0.1.0', releaseNotes: 'init' },
      itemMeta: {
        kind: 'plugin',
        id: 'weather',
        sourceRepository: 'https://github.com/noelle-silva/eucli-box-system-plugins',
      },
      generatedAt: '2026-12-24T00:00:00.000Z',
    },
  );
  assert.equal(document.artifacts.length, 2);
  assert.equal(document.artifacts[0].kind, 'tool');
  assert.equal(document.artifacts[1].kind, 'plugin');
});

test('upsertTopLevelObjectIndex updates host object, preserves sibling arrays, and seeds/appends versions history', () => {
  const existing = {
    catalogVersion: 2,
    generatedAt: '2026-12-01T00:00:00.000Z',
    host: {
      id: 'fast-window',
      name: 'Fast Window',
      version: '1.10.0',
      platforms: {
        windows: {
          installerType: 'msi',
          downloadUrl: 'https://github.com/eucli-projects/fast-window/releases/download/vhost-1.10.0/fast-window-1.10.0-windows-x64.msi',
          sha256: 'a'.repeat(64),
          sizeBytes: 3801088,
        },
      },
    },
    apps: [{ id: 'ai-once', name: 'AI Once', version: '0.2.0' }],
    plugins: [],
  };
  const target = {
    objectField: 'host',
    versionField: 'version',
    timestampField: 'generatedAt',
    historyField: 'versions',
    requireExistingIndex: true,
  };
  const nextEntry = {
    id: 'fast-window',
    name: 'Fast Window',
    version: '1.11.0',
    platforms: {
      windows: {
        installerType: 'msi',
        downloadUrl: 'https://github.com/eucli-projects/fast-window/releases/download/vhost-1.11.0/fast-window-1.11.0-windows-x64.msi',
        sha256: 'b'.repeat(64),
        sizeBytes: 3900000,
      },
    },
  };
  const { document, versionPolicy } = upsertTopLevelObjectIndex(existing, target, {
    id: 'fast-window',
    version: '1.11.0',
    entry: nextEntry,
    historyEntry: { version: '1.11.0', platforms: nextEntry.platforms },
    generatedAt: '2026-12-24T12:00:00.000Z',
  });

  assert.equal(versionPolicy.status, 'ok');
  assert.equal(document.catalogVersion, 2);
  assert.equal(document.apps.length, 1);
  assert.deepEqual(document.plugins, []);
  assert.equal(document.host.version, '1.11.0');
  assert.deepEqual(
    document.host.versions.map((v) => v.version),
    ['1.10.0', '1.11.0'],
  );

  // Reject downgrade even with force
  assert.throws(
    () =>
      upsertTopLevelObjectIndex(document, target, {
        id: 'fast-window',
        version: '1.10.9',
        entry: { ...nextEntry, version: '1.10.9' },
        generatedAt: '2026-12-24T13:00:00.000Z',
        force: true,
      }),
    /不允许回退/,
  );

  // Dry-run on same version succeeds cleanly
  const dry = upsertTopLevelObjectIndex(document, target, {
    id: 'fast-window',
    version: '1.11.0',
    entry: nextEntry,
    generatedAt: '2026-12-24T13:00:00.000Z',
    dryRun: true,
  });
  assert.equal(dry.versionPolicy.status, 'already-published-dry-run-only');
});
