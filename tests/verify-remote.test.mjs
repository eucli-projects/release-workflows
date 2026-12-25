import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { VerifyError } from '../lib/core/errors.mjs';
import { GitHubApiClient } from '../lib/core/github-api.mjs';
import {
  assertReleaseDownloadUrl,
  extractExistingVersions,
  verifyRemoteIndex,
} from '../lib/core/verify-remote.mjs';

function createProbeServer(handler) {
  let baseUrl = '';
  const server = http.createServer((req, res) => handler(req, res, baseUrl));
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve({
        baseUrl,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

function createFakeApiClient({
  releases = [],
  tags = [],
  indexDoc = null,
  probeResponses = new Map(),
} = {}) {
  const calls = {
    listReleases: [],
    listTags: [],
    getRepoFile: [],
    probeAssetUrl: [],
  };
  return {
    calls,
    async listReleases(repo, opts) {
      calls.listReleases.push({ repo, opts });
      return structuredClone(releases);
    },
    async listTags(repo, opts) {
      calls.listTags.push({ repo, opts });
      return structuredClone(tags);
    },
    async getRepoFile(repo, filePath, branch, opts) {
      calls.getRepoFile.push({ repo, filePath, branch, opts });
      if (indexDoc === null) return null;
      return {
        sha: 'remote-sha-1',
        content: typeof indexDoc === 'string' ? indexDoc : JSON.stringify(indexDoc, null, 2),
      };
    },
    async probeAssetUrl(url, opts) {
      calls.probeAssetUrl.push({ url, opts });
      if (typeof probeResponses === 'function') {
        return probeResponses(url, opts);
      }
      if (probeResponses.has(url)) {
        return probeResponses.get(url);
      }
      return { url, finalUrl: url, status: 404, ok: false, method: 'HEAD', contentLength: null };
    },
  };
}

test('GitHubApiClient.probeAssetUrl follows redirects and handles HEAD 200, 405/403 Range fallback, 404, and 503 retry', async () => {
  const seen = [];
  let flakyCount = 0;

  const srv = await createProbeServer((req, res, baseUrl) => {
    seen.push({ method: req.method, url: req.url, range: req.headers.range || '' });

    // Redirect -> HEAD 200
    if (req.url === '/redirect-asset') {
      res.writeHead(302, { Location: `${baseUrl}/cdn/final.zip` });
      res.end();
      return;
    }
    if (req.url === '/cdn/final.zip' && req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': '4096' });
      res.end();
      return;
    }

    // 405 on HEAD -> GET Range: bytes=0-0 -> 206 Partial Content
    if (req.url === '/head-405') {
      if (req.method === 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method === 'GET' && req.headers.range === 'bytes=0-0') {
        res.writeHead(206, {
          'Content-Range': 'bytes 0-0/8192',
          'Content-Length': '1',
        });
        res.end('X');
        return;
      }
    }

    // 403 on HEAD -> GET Range: bytes=0-0 -> 200 full Content-Length
    if (req.url === '/head-403') {
      if (req.method === 'HEAD') {
        res.writeHead(403);
        res.end();
        return;
      }
      if (req.method === 'GET' && req.headers.range === 'bytes=0-0') {
        res.writeHead(200, { 'Content-Length': '2048' });
        res.end('full-body-ignored');
        return;
      }
    }

    // 404 on HEAD -> must NOT fall back to GET
    if (req.url === '/missing') {
      res.writeHead(404);
      res.end();
      return;
    }

    // 503 transient -> retry succeeds
    if (req.url === '/flaky') {
      flakyCount += 1;
      if (flakyCount === 1) {
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': '512' });
      res.end();
      return;
    }

    res.writeHead(500);
    res.end();
  });

  try {
    const client = new GitHubApiClient({ maxRetries: 3, retryDelayMs: 0 });

    const r1 = await client.probeAssetUrl(`${srv.baseUrl}/redirect-asset`);
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 200);
    assert.equal(r1.method, 'HEAD');
    assert.equal(r1.contentLength, 4096);
    assert.equal(r1.finalUrl, `${srv.baseUrl}/cdn/final.zip`);

    const r2 = await client.probeAssetUrl(`${srv.baseUrl}/head-405`);
    assert.equal(r2.ok, true);
    assert.equal(r2.status, 206);
    assert.equal(r2.method, 'GET');
    assert.equal(r2.contentLength, 8192);

    const r3 = await client.probeAssetUrl(`${srv.baseUrl}/head-403`);
    assert.equal(r3.ok, true);
    assert.equal(r3.status, 200);
    assert.equal(r3.method, 'GET');
    assert.equal(r3.contentLength, 2048);

    const r4 = await client.probeAssetUrl(`${srv.baseUrl}/missing`);
    assert.equal(r4.ok, false);
    assert.equal(r4.status, 404);
    assert.equal(r4.method, 'HEAD');
    assert.equal(r4.contentLength, null);
    assert.equal(
      seen.filter((s) => s.url === '/missing').length,
      1,
      '404 on HEAD must not fall back to GET',
    );

    const r5 = await client.probeAssetUrl(`${srv.baseUrl}/flaky`);
    assert.equal(r5.ok, true);
    assert.equal(r5.status, 200);
    assert.equal(r5.contentLength, 512);
    assert.equal(flakyCount, 2);
  } finally {
    await srv.close();
  }
});

test('GitHubApiClient.listReleases and listTags query per_page=1 and support allowAnonymous fallback', async () => {
  const requests = [];
  const srv = await createProbeServer((req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '' });
    if (req.headers.authorization) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Forbidden for scoped token' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([]));
  });

  try {
    const client = new GitHubApiClient({
      releaseToken: 'scoped-tok',
      indexToken: '',
      apiBaseUrl: srv.baseUrl,
      retryDelayMs: 0,
    });
    const rels = await client.listReleases('example-org/sample-index', {
      perPage: 1,
      allowAnonymous: true,
    });
    const tags = await client.listTags('example-org/sample-index', {
      perPage: 1,
      allowAnonymous: true,
    });
    assert.deepEqual(rels, []);
    assert.deepEqual(tags, []);
    assert.ok(requests.some((r) => r.url === '/repos/example-org/sample-index/releases?per_page=1' && r.auth === ''));
    assert.ok(requests.some((r) => r.url === '/repos/example-org/sample-index/tags?per_page=1' && r.auth === ''));
  } finally {
    await srv.close();
  }
});

test('extractExistingVersions collects historical versions across all 3 index modes including legacy single-version seed', () => {
  assert.deepEqual(
    extractExistingVersions(
      {
        items: [{ id: 'app', version: '0.1.0' }],
      },
      { mode: 'aggregate-array', arrayField: 'items', historyField: 'versions' },
      'app',
    ),
    ['0.1.0'],
  );

  assert.deepEqual(
    extractExistingVersions(
      {
        artifacts: [
          { kind: 'alpha', id: 'widget', versions: [{ version: '1.0.0' }, { version: '1.1.0' }] },
          { kind: 'beta', id: 'widget', versions: [{ version: '2.0.0' }] },
        ],
      },
      {
        mode: 'aggregate-history',
        arrayField: 'artifacts',
        scopeFields: { kind: 'alpha' },
        versionsField: 'versions',
      },
      'widget',
    ),
    ['1.0.0', '1.1.0'],
  );

  assert.deepEqual(
    extractExistingVersions(
      {
        primary: { id: 'host', version: '1.10.0', versions: [{ version: '1.9.0' }, { version: '1.10.0' }] },
      },
      { mode: 'top-level-object', objectField: 'primary', historyField: 'versions' },
      'host',
    ),
    ['1.9.0', '1.10.0'],
  );
});

test('verifyRemoteIndex passes happy path for aggregate-array mode', async () => {
  const url = 'https://github.com/example-org/sample-app/releases/download/sample-app-v0.2.0/sample-app.zip';
  const api = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      generatedAt: '2026-12-25T00:00:00.000Z',
      items: [
        {
          id: 'sample-app',
          version: '0.2.0',
          assets: [{ name: 'sample-app.zip', downloadUrl: url, sizeBytes: 1234 }],
          versions: [
            {
              version: '0.1.0',
              assets: [
                {
                  name: 'sample-app-old.zip',
                  downloadUrl: 'https://github.com/example-org/sample-app/releases/download/sample-app-v0.1.0/sample-app-old.zip',
                  sizeBytes: 999,
                },
              ],
            },
            {
              version: '0.2.0',
              assets: [{ name: 'sample-app.zip', downloadUrl: url, sizeBytes: 1234 }],
            },
          ],
        },
      ],
    },
    probeResponses: new Map([
      [url, { url, finalUrl: url, status: 200, ok: true, method: 'HEAD', contentLength: 1234 }],
    ]),
  });

  const summary = await verifyRemoteIndex(api, {
    releaseRepo: 'example-org/sample-app',
    index: {
      mode: 'aggregate-array',
      repo: 'example-org/sample-index',
      branch: 'main',
      file: 'catalog.json',
      arrayField: 'items',
      idField: 'id',
      versionField: 'version',
      historyField: 'versions',
    },
    id: 'sample-app',
    version: '0.2.0',
    assets: [{ name: 'sample-app.zip', downloadUrl: url, sizeBytes: 1234 }],
    previousVersions: ['0.1.0'],
  });

  assert.equal(summary.ok, true);
  assert.equal(summary.pureIndexRepoChecked, true);
  assert.equal(summary.indexRepoReleasesCount, 0);
  assert.equal(summary.indexRepoTagsCount, 0);
  assert.deepEqual(summary.verifiedHistoricalVersions, ['0.1.0']);
  assert.equal(summary.verifiedAssets.length, 1);
  assert.equal(summary.verifiedAssets[0].actualSizeBytes, 1234);
  // Old historical version URL must NOT be probed.
  assert.equal(api.calls.probeAssetUrl.length, 1);
});

test('verifyRemoteIndex passes happy path for aggregate-history mode', async () => {
  const url = 'https://github.com/example-org/sample-plugin/releases/download/widget/v0.2.0/widget-0.2.0.tar.gz';
  const api = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      updatedAt: '2026-12-25T00:00:00.000Z',
      artifacts: [
        {
          kind: 'alpha',
          id: 'widget',
          versions: [
            { version: '0.1.0', downloadUrl: 'https://github.com/example-org/sample-plugin/releases/download/widget/v0.1.0/widget-0.1.0.tar.gz', sizeBytes: 500 },
            { version: '0.2.0', downloadUrl: url, sizeBytes: 777 },
          ],
        },
      ],
    },
    probeResponses: new Map([
      [url, { url, finalUrl: url, status: 206, ok: true, method: 'GET', contentLength: 777 }],
    ]),
  });

  const summary = await verifyRemoteIndex(api, {
    releaseRepo: 'example-org/sample-plugin',
    index: {
      mode: 'aggregate-history',
      repo: 'example-org/sample-index',
      branch: 'main',
      file: 'registry.json',
      arrayField: 'artifacts',
      scopeFields: { kind: 'alpha' },
      idField: 'id',
      versionsField: 'versions',
      versionField: 'version',
    },
    id: 'widget',
    version: '0.2.0',
    assets: [{ name: 'widget-0.2.0.tar.gz', downloadUrl: url, sizeBytes: 777 }],
    previousVersions: ['0.1.0'],
  });

  assert.equal(summary.ok, true);
  assert.equal(summary.indexMode, 'aggregate-history');
  assert.deepEqual(summary.verifiedHistoricalVersions, ['0.1.0']);
  assert.equal(summary.verifiedAssets[0].actualSizeBytes, 777);
});

test('verifyRemoteIndex passes happy path for top-level-object mode with nested platform URLs', async () => {
  const msiUrl = 'https://github.com/example-org/sample-host/releases/download/v1.11.0/sample-host-1.11.0.msi';
  const sumsUrl = 'https://github.com/example-org/sample-host/releases/download/v1.11.0/SHA256SUMS.txt';
  const api = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      catalogVersion: 2,
      generatedAt: '2026-12-25T00:00:00.000Z',
      primary: {
        id: 'sample-host',
        version: '1.11.0',
        platforms: {
          windows: {
            installerType: 'msi',
            downloadUrl: msiUrl,
            sizeBytes: 3900000,
          },
        },
        versions: [
          { version: '1.10.0', platforms: { windows: { downloadUrl: 'https://github.com/example-org/sample-host/releases/download/v1.10.0/sample-host-1.10.0.msi', sizeBytes: 3800000 } } },
          { version: '1.11.0', platforms: { windows: { downloadUrl: msiUrl, sizeBytes: 3900000 } } },
        ],
      },
    },
    probeResponses: new Map([
      [msiUrl, { url: msiUrl, finalUrl: msiUrl, status: 200, ok: true, method: 'HEAD', contentLength: 3900000 }],
      [sumsUrl, { url: sumsUrl, finalUrl: sumsUrl, status: 200, ok: true, method: 'HEAD', contentLength: 120 }],
    ]),
  });

  const summary = await verifyRemoteIndex(api, {
    releaseRepo: 'example-org/sample-host',
    index: {
      mode: 'top-level-object',
      repo: 'example-org/sample-index',
      branch: 'main',
      file: 'catalog.json',
      objectField: 'primary',
      versionField: 'version',
      historyField: 'versions',
    },
    id: 'sample-host',
    version: '1.11.0',
    assets: [
      { name: 'sample-host-1.11.0.msi', downloadUrl: msiUrl, sizeBytes: 3900000 },
      { name: 'SHA256SUMS.txt', downloadUrl: sumsUrl, sizeBytes: 120 },
    ],
    expectedEntryUrls: [msiUrl],
    previousVersions: ['1.10.0'],
  });

  assert.equal(summary.ok, true);
  assert.equal(summary.indexMode, 'top-level-object');
  assert.equal(summary.verifiedAssets.length, 2);
});

test('verifyRemoteIndex fails fast with VerifyError when pure index repo has a stray Release', async () => {
  const url = 'https://github.com/example-org/sample-app/releases/download/v1.0.0/sample-app.zip';
  const api = createFakeApiClient({
    releases: [{ id: 1, tag_name: 'v0.0.1-stray' }],
    tags: [],
    indexDoc: { items: [{ id: 'sample-app', version: '1.0.0', downloadUrl: url, sizeBytes: 10 }] },
    probeResponses: new Map([
      [url, { url, status: 200, ok: true, method: 'HEAD', contentLength: 10 }],
    ]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(api, {
        releaseRepo: 'example-org/sample-app',
        index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
        id: 'sample-app',
        version: '1.0.0',
        assets: [{ downloadUrl: url, sizeBytes: 10 }],
      }),
    (err) => err instanceof VerifyError && /Release/.test(err.message) && /v0\.0\.1-stray/.test(err.message),
  );
});

test('verifyRemoteIndex fails fast with VerifyError when pure index repo has a stray Tag', async () => {
  const url = 'https://github.com/example-org/sample-app/releases/download/v1.0.0/sample-app.zip';
  const api = createFakeApiClient({
    releases: [],
    tags: [{ name: 'stray-tag-v1' }],
    indexDoc: { items: [{ id: 'sample-app', version: '1.0.0', downloadUrl: url, sizeBytes: 10 }] },
    probeResponses: new Map([
      [url, { url, status: 200, ok: true, method: 'HEAD', contentLength: 10 }],
    ]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(api, {
        releaseRepo: 'example-org/sample-app',
        index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
        id: 'sample-app',
        version: '1.0.0',
        assets: [{ downloadUrl: url, sizeBytes: 10 }],
      }),
    (err) => err instanceof VerifyError && /Tag/.test(err.message) && /stray-tag-v1/.test(err.message),
  );
});

test('verifyRemoteIndex fails fast with VerifyError when any historical version disappears in re-fetched index', async () => {
  const url = 'https://github.com/example-org/sample-app/releases/download/v0.2.0/sample-app.zip';
  const api = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      items: [
        {
          id: 'sample-app',
          version: '0.2.0',
          downloadUrl: url,
          sizeBytes: 10,
          versions: [{ version: '0.2.0', downloadUrl: url, sizeBytes: 10 }],
        },
      ],
    },
    probeResponses: new Map([
      [url, { url, status: 200, ok: true, method: 'HEAD', contentLength: 10 }],
    ]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(api, {
        releaseRepo: 'example-org/sample-app',
        index: {
          mode: 'aggregate-array',
          repo: 'example-org/sample-index',
          file: 'catalog.json',
          arrayField: 'items',
          historyField: 'versions',
        },
        id: 'sample-app',
        version: '0.2.0',
        assets: [{ downloadUrl: url, sizeBytes: 10 }],
        previousVersions: ['0.1.0'],
      }),
    (err) => err instanceof VerifyError && /0\.1\.0/.test(err.message),
  );
});

test('verifyRemoteIndex fails fast with VerifyError when download URL points to indexRepo instead of releaseRepo', async () => {
  const badUrl = 'https://github.com/example-org/sample-index/releases/download/v1.0.0/sample-app.zip';
  const api = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      items: [{ id: 'sample-app', version: '1.0.0', downloadUrl: badUrl, sizeBytes: 10 }],
    },
    probeResponses: new Map([
      [badUrl, { url: badUrl, status: 200, ok: true, method: 'HEAD', contentLength: 10 }],
    ]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(api, {
        releaseRepo: 'example-org/sample-app',
        index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
        id: 'sample-app',
        version: '1.0.0',
        assets: [{ downloadUrl: badUrl, sizeBytes: 10 }],
      }),
    (err) => err instanceof VerifyError && /example-org\/sample-index/.test(err.message),
  );
  // Must fail BEFORE probing the forbidden URL.
  assert.equal(api.calls.probeAssetUrl.length, 0);

  assert.throws(
    () => assertReleaseDownloadUrl(badUrl, 'example-org/sample-app', 'example-org/sample-index'),
    VerifyError,
  );
});

test('verifyRemoteIndex fails fast with VerifyError when asset URL returns 404 or non-2xx', async () => {
  const url = 'https://github.com/example-org/sample-app/releases/download/v1.0.0/sample-app.zip';
  const api = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      items: [{ id: 'sample-app', version: '1.0.0', downloadUrl: url, sizeBytes: 10 }],
    },
    probeResponses: new Map([
      [url, { url, status: 404, ok: false, method: 'HEAD', contentLength: null }],
    ]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(api, {
        releaseRepo: 'example-org/sample-app',
        index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
        id: 'sample-app',
        version: '1.0.0',
        assets: [{ downloadUrl: url, sizeBytes: 10 }],
      }),
    (err) => err instanceof VerifyError && /404/.test(err.message),
  );
});

test('verifyRemoteIndex fails fast with VerifyError when Content-Length mismatches expected sizeBytes or is missing', async () => {
  const url = 'https://github.com/example-org/sample-app/releases/download/v1.0.0/sample-app.zip';
  const apiMismatch = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      items: [{ id: 'sample-app', version: '1.0.0', downloadUrl: url, sizeBytes: 100 }],
    },
    probeResponses: new Map([
      [url, { url, status: 200, ok: true, method: 'HEAD', contentLength: 99 }],
    ]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(apiMismatch, {
        releaseRepo: 'example-org/sample-app',
        index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
        id: 'sample-app',
        version: '1.0.0',
        assets: [{ downloadUrl: url, sizeBytes: 100 }],
      }),
    (err) => err instanceof VerifyError && /100/.test(err.message) && /99/.test(err.message),
  );

  const apiMissingLength = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      items: [{ id: 'sample-app', version: '1.0.0', downloadUrl: url, sizeBytes: 100 }],
    },
    probeResponses: new Map([
      [url, { url, status: 200, ok: true, method: 'HEAD', contentLength: null }],
    ]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(apiMissingLength, {
        releaseRepo: 'example-org/sample-app',
        index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
        id: 'sample-app',
        version: '1.0.0',
        assets: [{ downloadUrl: url, sizeBytes: 100 }],
      }),
    (err) => err instanceof VerifyError && /100/.test(err.message),
  );
});

test('verifyRemoteIndex fails fast with VerifyError when expected download URL is missing from re-fetched remote entry', async () => {
  const expectedUrl = 'https://github.com/example-org/sample-app/releases/download/v1.0.0/sample-app.zip';
  const otherUrl = 'https://github.com/example-org/sample-app/releases/download/v1.0.0/other.zip';
  const api = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      items: [{ id: 'sample-app', version: '1.0.0', downloadUrl: otherUrl, sizeBytes: 10 }],
    },
    probeResponses: new Map([
      [expectedUrl, { url: expectedUrl, status: 200, ok: true, method: 'HEAD', contentLength: 10 }],
      [otherUrl, { url: otherUrl, status: 200, ok: true, method: 'HEAD', contentLength: 10 }],
    ]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(api, {
        releaseRepo: 'example-org/sample-app',
        index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
        id: 'sample-app',
        version: '1.0.0',
        assets: [{ downloadUrl: expectedUrl, sizeBytes: 10 }],
      }),
    (err) => err instanceof VerifyError && err.message.includes(expectedUrl),
  );
});

test('verifyRemoteIndex detects missing history in aggregate-history and top-level-object modes and missing published version', async () => {
  const histUrl = 'https://github.com/example-org/sample-plugin/releases/download/v0.2.0/widget.tar.gz';
  const apiHist = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      artifacts: [{ kind: 'alpha', id: 'widget', versions: [{ version: '0.2.0', downloadUrl: histUrl, sizeBytes: 50 }] }],
    },
    probeResponses: new Map([[histUrl, { url: histUrl, status: 200, ok: true, method: 'HEAD', contentLength: 50 }]]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(apiHist, {
        releaseRepo: 'example-org/sample-plugin',
        index: { mode: 'aggregate-history', repo: 'example-org/sample-index', file: 'registry.json', scopeFields: { kind: 'alpha' } },
        id: 'widget',
        version: '0.2.0',
        assets: [{ downloadUrl: histUrl, sizeBytes: 50 }],
        previousVersions: ['0.1.0'],
      }),
    (err) => err instanceof VerifyError && /0\.1\.0/.test(err.message),
  );

  const objUrl = 'https://github.com/example-org/sample-host/releases/download/v2.0.0/host.msi';
  const apiObj = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      primary: {
        id: 'sample-host',
        version: '2.0.0',
        downloadUrl: objUrl,
        sizeBytes: 60,
        versions: [{ version: '2.0.0', downloadUrl: objUrl, sizeBytes: 60 }],
      },
    },
    probeResponses: new Map([[objUrl, { url: objUrl, status: 200, ok: true, method: 'HEAD', contentLength: 60 }]]),
  });

  await assert.rejects(
    () =>
      verifyRemoteIndex(apiObj, {
        releaseRepo: 'example-org/sample-host',
        index: { mode: 'top-level-object', repo: 'example-org/sample-index', file: 'catalog.json', objectField: 'primary', historyField: 'versions' },
        id: 'sample-host',
        version: '2.0.0',
        assets: [{ downloadUrl: objUrl, sizeBytes: 60 }],
        previousVersions: ['1.9.0'],
      }),
    (err) => err instanceof VerifyError && /1\.9\.0/.test(err.message),
  );

  // Published entry not persisted in remote index (still on older version)
  const apiStale = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: { items: [{ id: 'sample-app', version: '0.1.0', downloadUrl: objUrl, sizeBytes: 60 }] },
  });
  await assert.rejects(
    () =>
      verifyRemoteIndex(apiStale, {
        releaseRepo: 'example-org/sample-host',
        index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
        id: 'sample-app',
        version: '0.2.0',
      }),
    (err) => err instanceof VerifyError && /0\.2\.0/.test(err.message) && /0\.1\.0/.test(err.message),
  );
});

test('verifyRemoteIndex works standalone without explicit assets by extracting URLs and sizeBytes from remote index, and rejects recorded sizeBytes conflicts', async () => {
  const url = 'https://github.com/example-org/sample-app/releases/download/v1.0.0/sample-app.zip';
  const api = createFakeApiClient({
    releases: [],
    tags: [],
    indexDoc: {
      items: [{ id: 'sample-app', version: '1.0.0', downloadUrl: url, sizeBytes: 42 }],
    },
    probeResponses: new Map([[url, { url, status: 200, ok: true, method: 'HEAD', contentLength: 42 }]]),
  });

  const summary = await verifyRemoteIndex(api, {
    releaseRepo: 'example-org/sample-app',
    index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
    id: 'sample-app',
    version: '1.0.0',
  });
  assert.equal(summary.ok, true);
  assert.equal(summary.verifiedAssets.length, 1);
  assert.equal(summary.verifiedAssets[0].expectedSizeBytes, 42);
  assert.equal(summary.verifiedAssets[0].actualSizeBytes, 42);

  // Conflicting sizeBytes between remote index (42) and expected asset (99)
  await assert.rejects(
    () =>
      verifyRemoteIndex(api, {
        releaseRepo: 'example-org/sample-app',
        index: { mode: 'aggregate-array', repo: 'example-org/sample-index', file: 'catalog.json', arrayField: 'items' },
        id: 'sample-app',
        version: '1.0.0',
        assets: [{ downloadUrl: url, sizeBytes: 99 }],
      }),
    (err) => err instanceof VerifyError && /42/.test(err.message) && /99/.test(err.message),
  );
});

