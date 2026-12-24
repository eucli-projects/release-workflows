import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  packAndVerifyCpServer,
  readCpServerVersion,
  runCpServerRelease,
} from '../lib/channels/cp-server.mjs';
import { GitHubApiClient } from '../lib/core/github-api.mjs';

function createFixtureRepo(dir, version = '0.5.2') {
  const repo = path.join(dir, 'compute-pilot');
  fs.mkdirSync(path.join(repo, 'internal', 'protocol'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'internal', 'protocol', 'types.go'),
    `package protocol\n\nconst ServerVersion = "${version}"\n`,
    'utf8',
  );
  const daemonBin = path.join(dir, 'daemon.exe');
  const cliBin = path.join(dir, 'cli.exe');
  fs.writeFileSync(daemonBin, 'MZ-fake-compute-pilotd-binary');
  fs.writeFileSync(cliBin, 'MZ-fake-compute-pilot-cli-binary');
  return { repo, daemonBin, cliBin };
}

test('cp-server reads strict ServerVersion and packs binaries + SHA256SUMS.txt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-cp-srv-'));
  try {
    const { repo, daemonBin, cliBin } = createFixtureRepo(dir, '0.5.2');
    assert.equal(readCpServerVersion(repo), '0.5.2');

    const packed = packAndVerifyCpServer({
      repoDir: repo,
      outDir: path.join(dir, 'out'),
      prebuiltDaemonPath: daemonBin,
      prebuiltCliPath: cliBin,
      skipProbe: true,
    });
    assert.equal(packed.id, 'compute-pilotd');
    assert.equal(packed.version, '0.5.2');
    assert.equal(packed.assets.length, 3);
    const sums = fs.readFileSync(packed.sumsPath, 'utf8');
    assert.match(sums, /compute-pilotd-windows-x86_64\.exe/);
    assert.match(sums, /compute-pilot-windows-x86_64\.exe/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runCpServerRelease publishes self-repo release and updates self-repo catalog.json using release token only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-cp-srv-live-'));
  let catalogContent = JSON.stringify({
    generatedAt: '2026-12-15T00:00:00.000Z',
    releases: [
      {
        id: 'compute-pilotd',
        name: 'Compute Pilot Server',
        version: '0.5.1',
        tag: 'compute-pilotd-v0.5.1',
        platforms: {},
        assets: [],
      },
    ],
  });
  let uploadedCount = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const url = req.url || '';
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.includes('/contents/catalog.json')) {
        res.end(
          JSON.stringify({
            sha: 'sha-old-1',
            content: Buffer.from(catalogContent, 'utf8').toString('base64'),
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.includes('/releases/tags/compute-pilotd-v0.5.2')) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }
      if (req.method === 'POST' && url.endsWith('/releases')) {
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            id: 77,
            html_url: 'https://github.com/eucli-projects/compute-pilot/releases/tag/compute-pilotd-v0.5.2',
            upload_url: `http://127.0.0.1:${server.address().port}/uploads/77{?name,label}`,
            assets: [],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.startsWith('/uploads/77')) {
        uploadedCount += 1;
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 700 + uploadedCount }));
        return;
      }
      if (req.method === 'PUT' && url.includes('/contents/catalog.json')) {
        const payload = JSON.parse(bodyStr);
        catalogContent = Buffer.from(payload.content, 'base64').toString('utf8');
        res.end(
          JSON.stringify({
            commit: { html_url: 'https://github.com/eucli-projects/compute-pilot/commit/abc123' },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: `Unhandled ${req.method} ${url}` }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { repo, daemonBin, cliBin } = createFixtureRepo(dir, '0.5.2');
    // Self-repo publish works with ONLY releaseToken (no separate indexToken required)!
    const api = new GitHubApiClient({
      releaseToken: 'ghs_self_repo_token',
      indexToken: '',
      apiBaseUrl: `http://127.0.0.1:${server.address().port}`,
    });

    const result = await runCpServerRelease(
      {
        repoDir: repo,
        releaseRepo: 'eucli-projects/compute-pilot',
        prebuiltDaemonPath: daemonBin,
        prebuiltCliPath: cliBin,
        skipProbe: true,
      },
      api,
    );

    assert.equal(result.channel, 'cp-server');
    assert.equal(result.dryRun, false);
    assert.equal(result.tag, 'compute-pilotd-v0.5.2');
    assert.equal(uploadedCount, 3);

    const updated = JSON.parse(catalogContent);
    assert.equal(updated.releases.length, 1);
    assert.equal(updated.releases[0].version, '0.5.2');
    assert.equal(
      updated.releases[0].platforms['windows-x86_64'].fileName,
      'compute-pilotd-windows-x86_64.exe',
    );
    assert.deepEqual(
      updated.releases[0].versions.map((v) => v.version),
      ['0.5.1', '0.5.2'],
    );
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
