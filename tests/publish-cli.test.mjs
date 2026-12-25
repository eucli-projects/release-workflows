import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as core from '../lib/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISH_BIN = path.join(REPO_ROOT, 'bin', 'publish.mjs');

function execNodeAsync(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { encoding: 'utf8', env }, (error, stdout, stderr) => {
      resolve({ status: error ? error.code ?? 1 : 0, stdout, stderr });
    });
  });
}

function startMockGitHubServer(files) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname.startsWith('/repos/')) {
        const key = url.pathname;
        const content = files.get(key);
        if (content !== undefined) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              sha: 'mock-sha-001',
              content: Buffer.from(content, 'utf8').toString('base64'),
            }),
          );
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unhandled' }));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

test('lib/index.mjs exports all universal core primitives', () => {
  const expectedExports = [
    'ReleaseError',
    'ValidationError',
    'ManifestError',
    'PackageError',
    'VerifyError',
    'IndexError',
    'GitHubApiError',
    'ConflictError',
    'formatMissingIndexTokenError',
    'GitHubApiClient',
    'publishRelease',
    'verifyRemoteIndex',
    'extractExistingVersions',
    'assertReleaseDownloadUrl',
    'renderTag',
    'renderEntryTemplate',
    'evaluateVersionPolicy',
    'upsertAggregateArrayIndex',
    'upsertAggregateHistoryIndex',
    'upsertTopLevelObjectIndex',
    'renderIndexJson',
    'isSafeId',
    'parseSemverStrict',
    'compareSemverStrict',
    'normalizeRelativePath',
    'normalizeSingleFilename',
    'validateGitHubOwnerRepo',
    'parseGitHubOwnerRepo',
    'resolveGitOriginRepo',
    'readVersionSource',
    'containsVersionToken',
    'nowRfc3339Utc',
    'CHECKSUMS_FILE_NAME',
    'sha256Buffer',
    'sha256File',
    'artifactFacts',
    'formatChecksums',
    'verifyChecksumsFile',
    'packZipDir',
    'verifyZipArchive',
    'unpackZipSafe',
    'packTarGzDir',
    'unpackTarGzSafe',
  ];
  for (const name of expectedExports) {
    assert.ok(name in core, `Expected export ${name} in lib/index.mjs`);
  }
});

test('bin/publish.mjs supports dry-run publish from spec and inspect-index', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-cli-test-'));
  const assetPath = path.join(tmpDir, 'sample-artifact_1.2.0.bin');
  fs.writeFileSync(assetPath, 'hello-universal-core\n', 'utf8');

  const remoteCatalog = JSON.stringify({
    items: [{ id: 'sample-artifact', version: '1.1.0' }],
    generatedAt: '2026-01-01T00:00:00.000Z',
  });
  const files = new Map([
    ['/repos/example-org/sample-index/contents/catalog.json', remoteCatalog],
  ]);
  const mock = await startMockGitHubServer(files);

  try {
    const specPath = path.join(tmpDir, 'spec.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        releaseRepo: 'example-org/sample-app',
        id: 'sample-artifact',
        version: '1.2.0',
        tagTemplate: 'v{version}',
        assets: ['sample-artifact_1.2.0.bin'],
        index: {
          mode: 'aggregate-array',
          repo: 'example-org/sample-index',
          branch: 'main',
          file: 'catalog.json',
          arrayField: 'items',
          idField: 'id',
          versionField: 'version',
          timestampField: 'generatedAt',
        },
        entryTemplate: {
          id: '{{id}}',
          version: '{{version}}',
          downloadUrl: '{{downloadUrl}}',
          sha256: '{{sha256}}',
          sizeBytes: '{{sizeBytes}}',
        },
      }),
      'utf8',
    );

    const pubRes = await execNodeAsync(
      [PUBLISH_BIN, 'publish', '--spec', specPath, '--dry-run', '--json'],
      { ...process.env, GITHUB_API_URL: mock.baseUrl, GITHUB_TOKEN: '', INDEX_REPO_TOKEN: '' },
    );
    assert.equal(pubRes.status, 0, pubRes.stderr);
    const parsed = JSON.parse(pubRes.stdout);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.id, 'sample-artifact');
    assert.equal(parsed.version, '1.2.0');
    assert.equal(parsed.tag, 'v1.2.0');
    assert.equal(parsed.versionPolicy.status, 'ok');
    assert.equal(parsed.entry.downloadUrl, 'https://github.com/example-org/sample-app/releases/download/v1.2.0/sample-artifact_1.2.0.bin');

    const inspectRes = await execNodeAsync(
      [
        PUBLISH_BIN,
        'inspect-index',
        '--index-repo',
        'example-org/sample-index',
        '--index-file',
        'catalog.json',
      ],
      { ...process.env, GITHUB_API_URL: mock.baseUrl, GITHUB_TOKEN: '', INDEX_REPO_TOKEN: '' },
    );
    assert.equal(inspectRes.status, 0, inspectRes.stderr);
    const inspected = JSON.parse(inspectRes.stdout);
    assert.equal(inspected.items[0].id, 'sample-artifact');
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('bin/publish.mjs fails fast on missing --spec or unknown command', () => {
  const missingSpec = spawnSync(process.execPath, [PUBLISH_BIN, 'publish'], { encoding: 'utf8' });
  assert.notEqual(missingSpec.status, 0);
  assert.match(missingSpec.stderr, /VALIDATION_ERROR/);

  const unknownCmd = spawnSync(process.execPath, [PUBLISH_BIN, 'unknown-cmd'], { encoding: 'utf8' });
  assert.notEqual(unknownCmd.status, 0);
  assert.match(unknownCmd.stderr, /VALIDATION_ERROR/);

  const missingVerifyArgs = spawnSync(process.execPath, [PUBLISH_BIN, 'verify-remote'], { encoding: 'utf8' });
  assert.notEqual(missingVerifyArgs.status, 0);
  assert.match(missingVerifyArgs.stderr, /VALIDATION_ERROR/);
});

test('bin/publish.mjs verify-remote detects stray tags on pure index repo and reports VERIFY_ERROR', async () => {
  const remoteCatalog = JSON.stringify({
    items: [
      {
        id: 'sample-artifact',
        version: '1.2.0',
        downloadUrl: 'https://github.com/example-org/sample-app/releases/download/v1.2.0/sample-artifact_1.2.0.bin',
        sizeBytes: 21,
      },
    ],
    generatedAt: '2026-01-01T00:00:00.000Z',
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/repos/example-org/sample-index/releases') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/repos/example-org/sample-index/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ name: 'bad-tag-v1' }]));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/repos/example-org/sample-index/contents/catalog.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sha: 'mock-sha-001',
          content: Buffer.from(remoteCatalog, 'utf8').toString('base64'),
        }),
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const res = await execNodeAsync(
      [
        PUBLISH_BIN,
        'verify-remote',
        '--release-repo',
        'example-org/sample-app',
        '--index-repo',
        'example-org/sample-index',
        '--index-file',
        'catalog.json',
        '--index-mode',
        'aggregate-array',
        '--array-field',
        'items',
        '--id',
        'sample-artifact',
        '--version',
        '1.2.0',
      ],
      { ...process.env, GITHUB_API_URL: baseUrl, GITHUB_TOKEN: '', INDEX_REPO_TOKEN: '' },
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /VERIFY_ERROR/);
    assert.match(res.stderr, /bad-tag-v1/);

    // Also test --spec loading with verify-remote (missing historical version fails cleanly offline)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-cli-spec-'));
    try {
      const specPath = path.join(tmpDir, 'spec.json');
      fs.writeFileSync(
        specPath,
        JSON.stringify({
          releaseRepo: 'example-org/sample-app',
          id: 'sample-artifact',
          version: '1.2.0',
          index: {
            mode: 'aggregate-array',
            repo: 'example-org/sample-index',
            file: 'catalog.json',
            arrayField: 'items',
          },
        }),
        'utf8',
      );
      const specRes = await execNodeAsync(
        [PUBLISH_BIN, 'verify-remote', '--spec', specPath],
        { ...process.env, GITHUB_API_URL: baseUrl, GITHUB_TOKEN: '', INDEX_REPO_TOKEN: '' },
      );
      assert.notEqual(specRes.status, 0);
      assert.match(specRes.stderr, /VERIFY_ERROR/);
      assert.match(specRes.stderr, /bad-tag-v1/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    });
  }
});
