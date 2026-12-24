import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCpPluginEntryTemplate,
  packAndVerifyCpPlugin,
} from '../lib/channels/cp-plugin.mjs';

test('packAndVerifyCpPlugin packages zip + SHA256SUMS.txt and builds Compute Pilot catalog entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-ch-cp-'));
  try {
    const repo = path.join(dir, 'repo');
    const pluginDir = path.join(repo, 'plugins', 'comfyui-colab');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.mkdirSync(path.join(repo, 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'workflows', 'default.json'), '{"nodes":[]}');
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'comfyui-colab',
        name: 'ComfyUI × Colab',
        description: 'Scenario plugin',
        version: '0.9.3',
        protocol_version: 1,
        executable: 'comfyui-colab-plugin.exe',
        workflows_subdir: 'workflows',
        tags: ['Colab'],
      }),
    );

    const fakeBin = path.join(dir, 'comfyui-colab-plugin.exe');
    fs.writeFileSync(fakeBin, 'MZ-fake-cp-plugin');

    const packed = packAndVerifyCpPlugin({
      repoDir: repo,
      pluginId: 'comfyui-colab',
      outDir: path.join(dir, 'out'),
      skipProbe: true,
      prebuiltBinPath: fakeBin,
    });

    assert.equal(packed.zipFacts.fileName, 'comfyui-colab-v0.9.3-windows-x86_64.zip');
    assert.equal(packed.sumsFacts.fileName, 'SHA256SUMS.txt');

    const entry = buildCpPluginEntryTemplate(packed.manifest);
    assert.equal(entry.protocolVersion, 1);
    assert.equal(entry.platforms['windows-x86_64'].executable, 'comfyui-colab-plugin.exe');
    assert.equal(entry.platforms['windows-x86_64'].sizeBytes, '{{assets[0].sizeBytes}}');
    assert.equal(entry.assets, '{{assets}}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
