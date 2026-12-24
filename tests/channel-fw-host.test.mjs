import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  readFwHostVersion,
  runFwHostRelease,
  stageAndVerifyFwHostMsi,
} from '../lib/channels/fw-host.mjs';
import { GitHubApiClient } from '../lib/core/github-api.mjs';

function createHostFixture(dir, { pkg = '1.11.0', cargo = '1.11.0', tauri = '1.11.0' } = {}) {
  const repo = path.join(dir, 'fast-window');
  fs.mkdirSync(path.join(repo, 'src-tauri'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fast-window', version: pkg }));
  fs.writeFileSync(
    path.join(repo, 'src-tauri', 'Cargo.toml'),
    `[package]\nname = "fast-window"\nversion = "${cargo}"\n`,
  );
  fs.writeFileSync(
    path.join(repo, 'src-tauri', 'tauri.conf.json'),
    JSON.stringify({ productName: 'Fast Window', version: tauri }),
  );
  return repo;
}

test('fw-host rejects version mismatch across package.json, Cargo.toml, and tauri.conf.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-fw-host-ver-'));
  try {
    const repo = createHostFixture(dir, { pkg: '1.11.0', cargo: '1.10.0', tauri: '1.11.0' });
    assert.throws(() => readFwHostVersion(repo), /多处版本号不一致/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fw-host stages standardized MSI filename and rejects wrong version filename', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-fw-host-msi-'));
  try {
    const repo = createHostFixture(dir, { pkg: '1.11.0', cargo: '1.11.0', tauri: '1.11.0' });
    const badMsi = path.join(dir, 'fast-window-1.10.0-windows-x64.msi');
    fs.writeFileSync(badMsi, 'fake-msi-bytes');
    assert.throws(
      () => stageAndVerifyFwHostMsi({ repoDir: repo, msiPath: badMsi, outDir: path.join(dir, 'out') }),
      /未包含声明版本号/,
    );

    const goodMsi = path.join(dir, 'Fast Window_1.11.0_x64_en-US.msi');
    fs.writeFileSync(goodMsi, 'fake-msi-1.11.0-bytes');
    const staged = stageAndVerifyFwHostMsi({
      repoDir: repo,
      msiPath: goodMsi,
      outDir: path.join(dir, 'out'),
    });
    assert.equal(staged.assetName, 'fast-window-1.11.0-windows-x64.msi');
    assert.ok(fs.existsSync(staged.stagedPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runFwHostRelease publishes host MSI and updates catalog.json host object + versions history', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-fw-host-live-'));
  let catalogContent = JSON.stringify({
    catalogVersion: 2,
    generatedAt: '2026-12-15T00:00:00.000Z',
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
  });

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
            sha: 'sha-cat-1',
            content: Buffer.from(catalogContent, 'utf8').toString('base64'),
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.includes('/releases/tags/vhost-1.11.0')) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }
      if (req.method === 'POST' && url.endsWith('/releases')) {
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            id: 88,
            html_url: 'https://github.com/eucli-projects/fast-window/releases/tag/vhost-1.11.0',
            upload_url: `http://127.0.0.1:${server.address().port}/uploads/88{?name,label}`,
            assets: [],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.startsWith('/uploads/88')) {
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 801 }));
        return;
      }
      if (req.method === 'PUT' && url.includes('/contents/catalog.json')) {
        const payload = JSON.parse(bodyStr);
        catalogContent = Buffer.from(payload.content, 'base64').toString('utf8');
        res.end(
          JSON.stringify({
            commit: { html_url: 'https://github.com/eucli-projects/fast-window-plugins-download/commit/def456' },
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
    const repo = createHostFixture(dir, { pkg: '1.11.0', cargo: '1.11.0', tauri: '1.11.0' });
    const artifactDir = path.join(dir, 'artifacts');
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(path.join(artifactDir, 'fast-window-1.11.0-windows-x64.msi'), 'MSI-BINARY-CONTENT');

    const api = new GitHubApiClient({
      releaseToken: 'ghs_release',
      indexToken: 'github_pat_index',
      apiBaseUrl: `http://127.0.0.1:${server.address().port}`,
    });

    const result = await runFwHostRelease(
      {
        repoDir: repo,
        releaseRepo: 'eucli-projects/fast-window',
        artifactDir,
      },
      api,
    );

    assert.equal(result.channel, 'fw-host');
    assert.equal(result.tag, 'vhost-1.11.0');
    const updated = JSON.parse(catalogContent);
    assert.equal(updated.catalogVersion, 2);
    assert.equal(updated.apps.length, 1);
    assert.equal(updated.host.id, 'fast-window');
    assert.equal(updated.host.version, '1.11.0');
    assert.equal(updated.host.platforms.windows.installerType, 'msi');
    assert.deepEqual(
      updated.host.versions.map((v) => v.version),
      ['1.10.0', '1.11.0'],
    );
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
