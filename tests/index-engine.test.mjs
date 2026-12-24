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
  id: 'sample-tool',
  version: '0.3.2',
  tag: 'sample-tool-v0.3.2',
  releaseRepo: 'example-org/sample-tool',
  releaseRepoUrl: 'https://github.com/example-org/sample-tool',
  releaseUrl: 'https://github.com/example-org/sample-tool/releases/tag/sample-tool-v0.3.2',
  generatedAt: '2026-12-24T00:00:00.000Z',
  assets: [
    {
      name: 'sample-tool-v0.3.2-windows-x86_64.zip',
      downloadUrl: 'https://github.com/example-org/sample-tool/releases/download/sample-tool-v0.3.2/sample-tool-v0.3.2-windows-x86_64.zip',
      sha256: 'a'.repeat(64),
      sizeBytes: 12345,
    },
    {
      name: 'SHA256SUMS.txt',
      downloadUrl: 'https://github.com/example-org/sample-tool/releases/download/sample-tool-v0.3.2/SHA256SUMS.txt',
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
  assert.equal(rendered.id, 'sample-tool');
  assert.equal(rendered.size, 12345);
  assert.equal(rendered.secondSize, 120);
  assert.equal(rendered.firstUrl, sampleCtx.assets[0].downloadUrl);
  assert.equal(rendered.repoUrl, 'https://github.com/example-org/sample-tool');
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
    items: [
      {
        id: 'sample-app',
        name: 'Sample App',
        version: '0.3.0',
        versions: [{ version: '0.3.0', tag: 'vsample-app-0.3.0' }],
      },
    ],
    extras: [],
  };
  const target = {
    arrayField: 'items',
    idField: 'id',
    versionField: 'version',
    sortBy: 'name',
    timestampField: 'generatedAt',
    historyField: 'versions',
    requireExistingIndex: true,
  };
  const { document } = upsertAggregateArrayIndex(existing, target, {
    id: 'sample-app',
    version: '0.3.1',
    entry: { id: 'sample-app', name: 'Sample App', version: '0.3.1' },
    historyEntry: { version: '0.3.1', tag: 'vsample-app-0.3.1' },
    generatedAt: '2026-12-24T00:00:00.000Z',
  });
  assert.equal(document.items.length, 1);
  assert.equal(document.items[0].version, '0.3.1');
  assert.deepEqual(
    document.items[0].versions.map((v) => v.version),
    ['0.3.0', '0.3.1'],
  );

  // Force overwrite replaces matching version without duplicating it.
  const forced = upsertAggregateArrayIndex(document, target, {
    id: 'sample-app',
    version: '0.3.1',
    entry: { id: 'sample-app', name: 'Sample App', version: '0.3.1' },
    historyEntry: { version: '0.3.1', tag: 'vsample-app-0.3.1-fixed' },
    generatedAt: '2026-12-24T01:00:00.000Z',
    force: true,
  });
  assert.equal(forced.document.items[0].versions.length, 2);
  assert.equal(forced.document.items[0].versions[1].tag, 'vsample-app-0.3.1-fixed');
});

test('upsertAggregateHistoryIndex scopes by (kind, id) cleanly', () => {
  const existing = {
    schemaVersion: 2,
    updatedAt: '2026-12-01T00:00:00.000Z',
    artifacts: [
      {
        kind: 'alpha',
        id: 'widget',
        sourceRepository: 'https://github.com/example-org/sample-alpha-repo',
        versions: [{ version: '0.1.0' }],
      },
    ],
  };
  const { document } = upsertAggregateHistoryIndex(
    existing,
    {
      arrayField: 'artifacts',
      scopeFields: { kind: 'beta' },
      idField: 'id',
      versionsField: 'versions',
      versionField: 'version',
      timestampField: 'updatedAt',
      requireExistingIndex: true,
    },
    {
      id: 'widget',
      version: '0.1.0',
      versionEntry: { version: '0.1.0', releaseNotes: 'init' },
      itemMeta: {
        kind: 'beta',
        id: 'widget',
        sourceRepository: 'https://github.com/example-org/sample-beta-repo',
      },
      generatedAt: '2026-12-24T00:00:00.000Z',
    },
  );
  assert.equal(document.artifacts.length, 2);
  assert.equal(document.artifacts[0].kind, 'alpha');
  assert.equal(document.artifacts[1].kind, 'beta');
});

test('upsertTopLevelObjectIndex updates top-level object, preserves sibling arrays, and seeds/appends versions history', () => {
  const existing = {
    catalogVersion: 2,
    generatedAt: '2026-12-01T00:00:00.000Z',
    primary: {
      id: 'sample-host',
      name: 'Sample Host',
      version: '1.10.0',
      platforms: {
        windows: {
          installerType: 'msi',
          downloadUrl: 'https://github.com/example-org/sample-host/releases/download/v1.10.0/sample-host-1.10.0.msi',
          sha256: 'a'.repeat(64),
          sizeBytes: 3801088,
        },
      },
    },
    items: [{ id: 'sample-item', name: 'Sample Item', version: '0.2.0' }],
    extras: [],
  };
  const target = {
    objectField: 'primary',
    versionField: 'version',
    timestampField: 'generatedAt',
    historyField: 'versions',
    requireExistingIndex: true,
  };
  const nextEntry = {
    id: 'sample-host',
    name: 'Sample Host',
    version: '1.11.0',
    platforms: {
      windows: {
        installerType: 'msi',
        downloadUrl: 'https://github.com/example-org/sample-host/releases/download/v1.11.0/sample-host-1.11.0.msi',
        sha256: 'b'.repeat(64),
        sizeBytes: 3900000,
      },
    },
  };
  const { document, versionPolicy } = upsertTopLevelObjectIndex(existing, target, {
    id: 'sample-host',
    version: '1.11.0',
    entry: nextEntry,
    historyEntry: { version: '1.11.0', platforms: nextEntry.platforms },
    generatedAt: '2026-12-24T12:00:00.000Z',
  });

  assert.equal(versionPolicy.status, 'ok');
  assert.equal(document.catalogVersion, 2);
  assert.equal(document.items.length, 1);
  assert.deepEqual(document.extras, []);
  assert.equal(document.primary.version, '1.11.0');
  assert.deepEqual(
    document.primary.versions.map((v) => v.version),
    ['1.10.0', '1.11.0'],
  );

  // Reject downgrade even with force
  assert.throws(
    () =>
      upsertTopLevelObjectIndex(document, target, {
        id: 'sample-host',
        version: '1.10.9',
        entry: { ...nextEntry, version: '1.10.9' },
        generatedAt: '2026-12-24T13:00:00.000Z',
        force: true,
      }),
    /不允许回退/,
  );

  // Dry-run on same version succeeds cleanly
  const dry = upsertTopLevelObjectIndex(document, target, {
    id: 'sample-host',
    version: '1.11.0',
    entry: nextEntry,
    generatedAt: '2026-12-24T13:00:00.000Z',
    dryRun: true,
  });
  assert.equal(dry.versionPolicy.status, 'already-published-dry-run-only');
});
