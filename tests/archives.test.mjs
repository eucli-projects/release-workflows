import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { sha256File } from '../lib/core/sha256.mjs';
import { packTarGzDir, unpackTarGzSafe } from '../lib/core/tar.mjs';
import { crc32, packZipDir, unpackZipSafe, verifyZipArchive } from '../lib/core/zip.mjs';

test('packZipDir is byte-deterministic and verifyZipArchive validates CRC32 + required entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-zip-'));
  try {
    const src = path.join(dir, 'src');
    fs.mkdirSync(path.join(src, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(src, 'app.exe'), Buffer.from('MZ-payload-bytes'));
    fs.writeFileSync(path.join(src, 'docs', 'guide.md'), '# Guide\n');

    const zip1 = path.join(dir, 'a.zip');
    const zip2 = path.join(dir, 'b.zip');
    packZipDir(src, zip1);
    packZipDir(src, zip2);
    assert.equal(sha256File(zip1), sha256File(zip2));

    const verified = verifyZipArchive(zip1, ['app.exe', 'docs/guide.md']);
    assert.equal(verified.entries.length, 2);

    const unpacked = path.join(dir, 'out');
    unpackZipSafe(zip1, unpacked);
    assert.equal(fs.readFileSync(path.join(unpacked, 'app.exe'), 'utf8'), 'MZ-payload-bytes');
    assert.equal(fs.readFileSync(path.join(unpacked, 'docs', 'guide.md'), 'utf8'), '# Guide\n');

    // Tamper CRC32 in central directory -> must fail fast.
    const tampered = Buffer.from(fs.readFileSync(zip1));
    const cdOffset = tampered.readUInt32LE(tampered.length - 6);
    tampered.writeUInt32LE(0xdeadbeef, cdOffset + 16);
    const badZip = path.join(dir, 'bad.zip');
    fs.writeFileSync(badZip, tampered);
    assert.throws(() => verifyZipArchive(badZip), /CRC32/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unpackZipSafe rejects path traversal, absolute paths, drive prefixes, and Unix symlinks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-zip-evil-'));
  try {
    const makeEvilZip = (entryName, extAttr = (0o100644 << 16) >>> 0) => {
      const data = Buffer.from('evil');
      const nameBuf = Buffer.from(entryName, 'utf8');
      const checksum = crc32(data);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0, 8); // stored
      local.writeUInt32LE(checksum, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE((3 << 8) | 20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(0, 10);
      central.writeUInt32LE(checksum, 16);
      central.writeUInt32LE(data.length, 20);
      central.writeUInt32LE(data.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(extAttr, 38);
      central.writeUInt32LE(0, 42);

      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(central.length + nameBuf.length, 12);
      eocd.writeUInt32LE(local.length + nameBuf.length + data.length, 16);
      return Buffer.concat([local, nameBuf, data, central, nameBuf, eocd]);
    };

    for (const badName of ['../evil.txt', '..\\evil.txt', '/etc/passwd', 'C:/evil.txt']) {
      const p = path.join(dir, 'evil.zip');
      fs.writeFileSync(p, makeEvilZip(badName));
      assert.throws(() => unpackZipSafe(p, path.join(dir, 'out')), /不安全路径/);
    }

    const symZip = path.join(dir, 'symlink.zip');
    fs.writeFileSync(symZip, makeEvilZip('link', (0o120777 << 16) >>> 0));
    assert.throws(() => unpackZipSafe(symZip, path.join(dir, 'out')), /符号链接/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('packTarGzDir is byte-deterministic, stamps 0o755 on executable, and rejects symlinks/traversal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-tar-'));
  try {
    const src = path.join(dir, 'src');
    fs.mkdirSync(path.join(src, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(src, 'sample-bin'), Buffer.from('\x7fELF-demo'));
    fs.writeFileSync(path.join(src, 'docs', 'usage.md'), '# Usage\n');

    const t1 = path.join(dir, 'a.tar.gz');
    const t2 = path.join(dir, 'b.tar.gz');
    packTarGzDir(src, t1, { executableRel: 'sample-bin' });
    packTarGzDir(src, t2, { executableRel: 'sample-bin' });
    assert.equal(sha256File(t1), sha256File(t2));

    const out = path.join(dir, 'out');
    const modes = unpackTarGzSafe(t1, out);
    assert.equal(modes.get('sample-bin'), 0o755);
    assert.equal(modes.get('docs/usage.md'), 0o644);
    assert.equal(fs.readFileSync(path.join(out, 'sample-bin'), 'utf8'), '\x7fELF-demo');

    // Craft a tar.gz containing a symlink (typeflag '2') -> must reject.
    const hdr = Buffer.alloc(512, 0);
    hdr.write('badlink', 0, 'utf8');
    hdr.write('0000777\0', 100, 'ascii');
    hdr.write('0000000\0', 108, 'ascii');
    hdr.write('0000000\0', 116, 'ascii');
    hdr.write('00000000000\0', 124, 'ascii');
    hdr.write('00000000000\0', 136, 'ascii');
    hdr.fill(0x20, 148, 156);
    hdr[156] = '2'.charCodeAt(0);
    hdr.write('ustar\0', 257, 'ascii');
    hdr.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
    hdr[154] = 0;
    hdr[155] = 0x20;
    const evilTar = path.join(dir, 'evil.tar.gz');
    fs.writeFileSync(evilTar, zlib.gzipSync(Buffer.concat([hdr, Buffer.alloc(1024, 0)])));
    assert.throws(() => unpackTarGzSafe(evilTar, path.join(dir, 'evil-out')), /不允许的条目类型/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
