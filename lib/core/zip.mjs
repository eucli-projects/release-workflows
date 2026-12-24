import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PackageError } from './errors.mjs';
import { hasWindowsDrivePrefix } from './semver.mjs';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Standard IEEE 802.3 CRC-32 checksum.
 */
export function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Validate and normalize an archive entry path, rejecting traversal, absolute paths,
 * Windows drive prefixes, and null bytes.
 * Returns `null` for harmless root-only entries (e.g. `.` or `./`).
 */
export function safeArchiveEntryPath(rawName, { rejectBackslash = false } = {}) {
  if (typeof rawName !== 'string' || rawName.includes('\0')) {
    throw new PackageError(`压缩包含不安全路径：${rawName}`);
  }
  if (rejectBackslash && rawName.includes('\\')) {
    throw new PackageError(`压缩包含不安全路径：${rawName}`);
  }
  const normalized = rawName.replace(/\\/g, '/');
  if (!normalized || normalized === '.' || normalized === './') {
    return null;
  }
  if (normalized.startsWith('/') || hasWindowsDrivePrefix(normalized)) {
    throw new PackageError(`压缩包含不安全路径：${rawName}`);
  }
  const isDir = normalized.endsWith('/');
  const parts = [];
  for (const seg of normalized.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new PackageError(`压缩包含不安全路径：${rawName}`);
    }
    parts.push(seg);
  }
  if (parts.length === 0) return null;
  return { rel: parts.join('/'), isDir };
}

function collectFilesSorted(rootDir) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new PackageError(`发布压缩包不允许包含符号链接：${fullPath}`);
      }
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
        files.push({ rel, fullPath });
      }
    }
  }
  walk(rootDir);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return files;
}

/**
 * Pack `sourceDir` into a byte-deterministic RFC ZIP 2.0 archive (Deflate, fixed DOS epoch).
 */
export function packZipDir(sourceDir, zipPath) {
  const files = collectFilesSorted(sourceDir);
  if (files.length === 0) {
    throw new PackageError(`待打包目录为空，无法创建 ZIP：${sourceDir}`);
  }

  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  // Deterministic DOS timestamp: 1980-01-01 00:00:00
  const dosTime = 0x0000;
  const dosDate = 0x0021;

  for (const file of files) {
    const raw = fs.readFileSync(file.fullPath);
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const checksum = crc32(raw);
    const nameBuf = Buffer.from(file.rel, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(zipPath, Buffer.concat([...localChunks, centralDir, eocd]));
}

/**
 * Parse, validate, and decompress every entry in a ZIP archive.
 */
function parseZipBuffer(buf, { rejectBackslash = false } = {}) {
  if (buf.length < 22) {
    throw new PackageError('ZIP 压缩包已截断或损坏');
  }
  let eocdOffset = -1;
  const minScan = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minScan; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new PackageError('ZIP 压缩包缺少 End-of-Central-Directory 记录');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) {
    throw new PackageError('ZIP Central Directory 边界无效');
  }

  const entries = [];
  let cursor = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > eocdOffset || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new PackageError(`ZIP Central Directory 第 ${idx} 项签名无效`);
    }
    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const extAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    const madeByHost = versionMadeBy >> 8;
    const unixMode = (extAttr >>> 16) & 0o170000;
    if (madeByHost === 3 && unixMode === 0o120000) {
      throw new PackageError(`ZIP 压缩包不允许包含符号链接：${rawName}`);
    }

    const safe = safeArchiveEntryPath(rawName, { rejectBackslash });
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new PackageError(`ZIP Local File Header 签名无效：${rawName}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buf.length) {
      throw new PackageError(`ZIP 条目数据越界：${rawName}`);
    }

    const compSlice = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = compSlice;
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compSlice);
      } catch (err) {
        throw new PackageError(`ZIP 条目解压失败（${rawName}）：${err.message}`);
      }
    } else {
      throw new PackageError(`不支持的 ZIP 压缩方式 (${method})：${rawName}`);
    }

    if (data.length !== uncompSize) {
      throw new PackageError(`ZIP 条目解压大小不匹配：${rawName}`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new PackageError(`ZIP 条目 CRC32 校验失败：${rawName}`);
    }

    if (safe) {
      entries.push({
        name: safe.rel,
        isDir: safe.isDir,
        size: uncompSize,
        data,
      });
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

/**
 * Verify ZIP integrity, path safety, CRC32, and optional required entries.
 */
export function verifyZipArchive(zipPath, requiredEntries = [], { strictPosix = true } = {}) {
  let buf;
  try {
    buf = fs.readFileSync(zipPath);
  } catch (err) {
    throw new PackageError(`打开 ZIP 失败（${zipPath}）：${err.message}`);
  }
  const entries = parseZipBuffer(buf, { rejectBackslash: strictPosix });
  const fileNames = new Set(entries.filter((e) => !e.isDir).map((e) => e.name));
  for (const req of requiredEntries) {
    if (!fileNames.has(req)) {
      throw new PackageError(`ZIP 压缩包缺少必需条目：${req}`);
    }
  }
  return {
    sizeBytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    entries: entries.map((e) => ({ name: e.name, isDir: e.isDir, size: e.size })),
  };
}

/**
 * Safely unpack a ZIP archive into `targetDir` after validating every entry.
 */
export function unpackZipSafe(zipPath, targetDir) {
  let buf;
  try {
    buf = fs.readFileSync(zipPath);
  } catch (err) {
    throw new PackageError(`打开 ZIP 失败（${zipPath}）：${err.message}`);
  }
  const entries = parseZipBuffer(buf, { rejectBackslash: false });
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of entries) {
    const dest = path.join(targetDir, ...entry.name.split('/'));
    if (entry.isDir) {
      fs.mkdirSync(dest, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, entry.data);
  }
  return entries.filter((e) => !e.isDir).map((e) => e.name);
}
