import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { VerifyError } from '../lib/core/errors.mjs';
import { GitHubApiClient } from '../lib/core/github-api.mjs';
import { publishRelease } from '../lib/core/publisher.mjs';

function createMockGitHubServer() {
  const state = {
    releases: new Map(), // tag -> { id, tag_name, html_url, upload_url, assets: [] }
    indexRepoReleases: [],
    indexRepoTags: [],
    deletedReleases: [],
    deletedTags: [],
    indexSha: 'sha-v1',
    indexContent: JSON.stringify(
      {
        generatedAt: '2026-12-01T00:00:00.000Z',
        tools: [
          {
            id: 'demo',
            version: '0.1.0',
            tag: 'demo-v0.1.0',
            versions: [{ version: '0.1.0', tag: 'demo-v0.1.0' }],
          },
        ],
      },
      null,
      2,
    ),
    failNextIndexPutStatus: [], // queue of statuses to simulate 409 or 500/422
    nextReleaseId: 100,
    nextAssetId: 500,
    seenRequests: [],
  };

  let baseUrl = '';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const urlObj = new URL(req.url, baseUrl);
      state.seenRequests.push({
        method: req.method,
        pathname: urlObj.pathname,
        search: urlObj.search,
        auth: req.headers.authorization || '',
      });

      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(obj === null ? '' : JSON.stringify(obj));
      };

      // GET index repo releases (pure index repo zero-artifact check)
      if (req.method === 'GET' && urlObj.pathname === '/repos/me/index-repo/releases') {
        return send(200, state.indexRepoReleases);
      }

      // GET index repo tags (pure index repo zero-artifact check)
      if (req.method === 'GET' && urlObj.pathname === '/repos/me/index-repo/tags') {
        return send(200, state.indexRepoTags);
      }

      // GET index file
      if (req.method === 'GET' && urlObj.pathname === '/repos/me/index-repo/contents/catalog.json') {
        return send(200, {
          sha: state.indexSha,
          content: Buffer.from(state.indexContent, 'utf8').toString('base64'),
        });
      }

      // PUT index file
      if (req.method === 'PUT' && urlObj.pathname === '/repos/me/index-repo/contents/catalog.json') {
        if (state.failNextIndexPutStatus.length > 0) {
          const code = state.failNextIndexPutStatus.shift();
          return send(code, { message: `simulated ${code}` });
        }
        const payload = JSON.parse(bodyBuf.toString('utf8'));
        state.indexContent = Buffer.from(payload.content, 'base64').toString('utf8');
        state.indexSha = `sha-${Date.now()}`;
        return send(200, { commit: { html_url: 'https://github.com/me/index-repo/commit/abc123' } });
      }

      // GET release by tag (handles slash-encoded tags like tool%2Fv0.2.0)
      const tagGet = /^\/repos\/me\/app-repo\/releases\/tags\/(.+)$/.exec(urlObj.pathname);
      if (req.method === 'GET' && tagGet) {
        const tag = decodeURIComponent(tagGet[1]);
        const rel = state.releases.get(tag);
        return rel ? send(200, rel) : send(404, { message: 'Not Found' });
      }

      // POST create release
      if (req.method === 'POST' && urlObj.pathname === '/repos/me/app-repo/releases') {
        const payload = JSON.parse(bodyBuf.toString('utf8'));
        const id = state.nextReleaseId++;
        const rel = {
          id,
          tag_name: payload.tag_name,
          html_url: `https://github.com/me/app-repo/releases/tag/${payload.tag_name}`,
          upload_url: `${baseUrl}/uploads/releases/${id}/assets{?name,label}`,
          assets: [],
        };
        state.releases.set(payload.tag_name, rel);
        return send(201, rel);
      }

      // POST upload asset
      const uploadMatch = /^\/uploads\/releases\/(\d+)\/assets$/.exec(urlObj.pathname);
      if (req.method === 'POST' && uploadMatch) {
        const relId = Number(uploadMatch[1]);
        const name = urlObj.searchParams.get('name');
        const asset = { id: state.nextAssetId++, name, size: bodyBuf.length };
        for (const rel of state.releases.values()) {
          if (rel.id === relId) rel.assets.push(asset);
        }
        return send(201, asset);
      }

      // DELETE release
      const delRel = /^\/repos\/me\/app-repo\/releases\/(\d+)$/.exec(urlObj.pathname);
      if (req.method === 'DELETE' && delRel) {
        const relId = Number(delRel[1]);
        state.deletedReleases.push(relId);
        for (const [k, v] of state.releases.entries()) {
          if (v.id === relId) state.releases.delete(k);
        }
        return send(204, null);
      }

      // DELETE tag ref (supports slash tags like /git/refs/tags/tool/v0.2.0)
      const delTag = /^\/repos\/me\/app-repo\/git\/refs\/tags\/(.+)$/.exec(urlObj.pathname);
      if (req.method === 'DELETE' && delTag) {
        state.deletedTags.push(delTag[1]);
        return send(204, null);
      }

      return send(404, { message: `Unhandled ${req.method} ${urlObj.pathname}` });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve({
        baseUrl,
        state,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function makeTempAsset(dir, name = 'demo.zip', content = 'zip-bytes') {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

const baseSpec = (assetPath, overrides = {}) => ({
  releaseRepo: 'me/app-repo',
  id: 'demo',
  version: '0.2.0',
  tagTemplate: '{id}-v{version}',
  assets: [assetPath],
  entryTemplate: {
    id: '{{id}}',
    version: '{{version}}',
    tag: '{{tag}}',
    assets: '{{assets}}',
  },
  historyEntryTemplate: {
    version: '{{version}}',
    tag: '{{tag}}',
    assets: '{{assets}}',
  },
  index: {
    mode: 'aggregate-array',
    repo: 'me/index-repo',
    branch: 'main',
    file: 'catalog.json',
    arrayField: 'tools',
    idField: 'id',
    versionField: 'version',
    sortBy: 'id',
    timestampField: 'generatedAt',
    historyField: 'versions',
    requireExistingIndex: true,
  },
  ...overrides,
});

test('dry-run works without indexToken for same and newer versions, and fails on downgrade', async () => {
  const mock = await createMockGitHubServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-pub-'));
  try {
    const asset = makeTempAsset(dir);
    const client = new GitHubApiClient({
      releaseToken: '',
      indexToken: '',
      apiBaseUrl: mock.baseUrl,
      retryDelayMs: 0,
    });

    const dryNew = await publishRelease(client, baseSpec(asset, { dryRun: true, version: '0.2.0' }));
    assert.equal(dryNew.dryRun, true);
    assert.equal(dryNew.versionPolicy.status, 'ok');
    assert.equal(mock.state.releases.size, 0);

    const drySame = await publishRelease(client, baseSpec(asset, { dryRun: true, version: '0.1.0' }));
    assert.equal(drySame.versionPolicy.status, 'already-published-dry-run-only');

    await assert.rejects(
      () => publishRelease(client, baseSpec(asset, { dryRun: true, version: '0.0.9' })),
      /不允许回退/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test('live publish fails fast with self-guided org diagnostic when inside org and indexToken is missing', async () => {
  const mock = await createMockGitHubServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-pub-tok-'));
  try {
    const asset = makeTempAsset(dir);
    const client = new GitHubApiClient({
      releaseToken: 'rel-tok',
      indexToken: '',
      apiBaseUrl: mock.baseUrl,
      retryDelayMs: 0,
    });

    await assert.rejects(
      () => publishRelease(client, baseSpec(asset)),
      (err) => {
        assert.match(err.message, /INDEX_REPO_TOKEN/);
        assert.match(err.message, /已归属组织 "me"/);
        assert.match(err.message, /Settings -> Secrets and variables -> Actions/);
        assert.match(err.message, /Public/);
        return true;
      },
    );
    assert.equal(mock.state.releases.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test('live publish fails fast with self-guided transfer command when repo is outside target org', async () => {
  const mock = await createMockGitHubServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-pub-org-'));
  try {
    const asset = makeTempAsset(dir);
    const client = new GitHubApiClient({
      releaseToken: 'rel-tok',
      indexToken: '',
      apiBaseUrl: mock.baseUrl,
      retryDelayMs: 0,
    });

    await assert.rejects(
      () =>
        publishRelease(
          client,
          baseSpec(asset, {
            releaseRepo: 'personal-user/new-app',
            index: {
              ...baseSpec(asset).index,
              repo: 'example-org/sample-index',
            },
          }),
        ),
      (err) => {
        assert.match(err.message, /归属于 "personal-user"，不在目标索引组织 "example-org" 名下/);
        assert.match(err.message, /gh api -X POST repos\/personal-user\/new-app\/transfer -f new_owner=example-org/);
        assert.match(err.message, /git remote set-url origin https:\/\/github\.com\/example-org\/new-app\.git/);
        return true;
      },
    );
    assert.equal(mock.state.releases.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test('live publish retries 409 Conflict on index commit and runs post-publish remote verification automatically', async () => {
  const mock = await createMockGitHubServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-pub-409-'));
  try {
    const asset = makeTempAsset(dir);
    const expectedSize = fs.statSync(asset).size;
    mock.state.failNextIndexPutStatus = [409];
    const probedUrls = [];
    const client = new GitHubApiClient({
      releaseToken: 'rel-tok',
      indexToken: 'idx-tok',
      apiBaseUrl: mock.baseUrl,
      retryDelayMs: 0,
      probeAssetUrl: async (url) => {
        probedUrls.push(url);
        return { url, finalUrl: url, status: 200, ok: true, method: 'HEAD', contentLength: expectedSize };
      },
    });

    const result = await publishRelease(client, baseSpec(asset));
    assert.equal(result.dryRun, false);
    assert.equal(result.indexCommitUrl, 'https://github.com/me/index-repo/commit/abc123');
    const updatedIndex = JSON.parse(mock.state.indexContent);
    assert.equal(updatedIndex.tools[0].version, '0.2.0');
    assert.equal(updatedIndex.tools[0].versions.length, 2);
    assert.ok(result.remoteVerification, 'Expected remoteVerification summary on live publish');
    assert.equal(result.remoteVerification.ok, true);
    assert.deepEqual(result.remoteVerification.verifiedHistoricalVersions, ['0.1.0']);
    assert.deepEqual(probedUrls, [
      'https://github.com/me/app-repo/releases/download/demo-v0.2.0/demo.zip',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test('dry-run publish skips post-publish remote verification completely', async () => {
  const mock = await createMockGitHubServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-pub-dry-skip-'));
  try {
    const asset = makeTempAsset(dir);
    mock.state.indexRepoReleases = [{ id: 999, tag_name: 'stray-release' }];
    let probeCalled = false;
    const client = new GitHubApiClient({
      releaseToken: '',
      indexToken: '',
      apiBaseUrl: mock.baseUrl,
      retryDelayMs: 0,
      probeAssetUrl: async () => {
        probeCalled = true;
        throw new Error('should not probe during dry-run');
      },
    });

    const result = await publishRelease(client, baseSpec(asset, { dryRun: true }));
    assert.equal(result.dryRun, true);
    assert.equal(result.remoteVerification, null);
    assert.equal(probeCalled, false);
    assert.equal(
      mock.state.seenRequests.filter((r) => r.pathname.endsWith('/releases') || r.pathname.endsWith('/tags')).length,
      0,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test('live publish fails fast with VerifyError (noting release/index already written) when post-publish verification fails', async () => {
  const mock = await createMockGitHubServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-pub-verify-fail-'));
  try {
    const asset = makeTempAsset(dir);
    mock.state.indexRepoTags = [{ name: 'forbidden-tag' }];
    const client = new GitHubApiClient({
      releaseToken: 'rel-tok',
      indexToken: 'idx-tok',
      apiBaseUrl: mock.baseUrl,
      retryDelayMs: 0,
      probeAssetUrl: async (url) => ({
        url,
        finalUrl: url,
        status: 200,
        ok: true,
        method: 'HEAD',
        contentLength: fs.statSync(asset).size,
      }),
    });

    await assert.rejects(
      () => publishRelease(client, baseSpec(asset)),
      (err) =>
        err instanceof VerifyError &&
        /已写入/.test(err.message) &&
        /forbidden-tag/.test(err.message),
    );
    // Release and index were already committed and NOT silently rolled back.
    assert.equal(mock.state.releases.size, 1);
    assert.equal(JSON.parse(mock.state.indexContent).tools[0].version, '0.2.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test('live publish allows explicit skipRemoteVerify opt-out', async () => {
  const mock = await createMockGitHubServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-pub-skip-opt-'));
  try {
    const asset = makeTempAsset(dir);
    mock.state.indexRepoTags = [{ name: 'ignored-when-opted-out' }];
    let probeCalled = false;
    const client = new GitHubApiClient({
      releaseToken: 'rel-tok',
      indexToken: 'idx-tok',
      apiBaseUrl: mock.baseUrl,
      retryDelayMs: 0,
      probeAssetUrl: async () => {
        probeCalled = true;
        return { status: 200, ok: true, contentLength: 1 };
      },
    });

    const result = await publishRelease(client, baseSpec(asset, { skipRemoteVerify: true }));
    assert.equal(result.dryRun, false);
    assert.equal(result.remoteVerification, null);
    assert.equal(probeCalled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test('live publish rolls back newly created release and slash-tag ref on index failure', async () => {
  const mock = await createMockGitHubServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-pub-rb-'));
  try {
    const asset = makeTempAsset(dir);
    mock.state.failNextIndexPutStatus = [422];
    const client = new GitHubApiClient({
      releaseToken: 'rel-tok',
      indexToken: 'idx-tok',
      apiBaseUrl: mock.baseUrl,
      retryDelayMs: 0,
    });

    await assert.rejects(
      () => publishRelease(client, baseSpec(asset, { tagTemplate: '{id}/v{version}' })),
      /HTTP 422/,
    );
    assert.equal(mock.state.releases.size, 0);
    assert.equal(mock.state.deletedReleases.length, 1);
    assert.deepEqual(mock.state.deletedTags, ['demo/v0.2.0']);
    // Confirm tag lookup used %2F encoding while download URL kept unencoded `/`
    const tagLookup = mock.state.seenRequests.find((r) => r.pathname.includes('/releases/tags/'));
    assert.equal(tagLookup.pathname, '/repos/me/app-repo/releases/tags/demo%2Fv0.2.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});
