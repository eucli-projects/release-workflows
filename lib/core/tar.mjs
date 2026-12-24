import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PackageError } from './errors.mjs';
import { safeArchiveEntryPath } from './zip.mjs';

const BLOCK_SIZE = 512;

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

function splitUstarPath(rel) {
  const fullBytes = Buffer.from(rel, 'utf8');
  if (fullBytes.length <= 100) {
    return { prefix: '', name: rel };
  }
  // Find a `/` split point where prefix <= 155 bytes and name <= 100 bytes.
  let idx = rel.indexOf('/');
  while (idx !== -1) {
    const prefix = rel.slice(0, idx);
    const name = rel.slice(idx + 1);
    if (
      Buffer.byteLength(prefix, 'utf8') <= 155 &&
      Buffer.byteLength(name, 'utf8') <= 100 &&
      name.length > 0
    ) {
      return { prefix, name };
    }
    idx = rel.indexOf('/', idx + 1);
  }
  throw new PackageError(`USTAR 路径超出最大长度限制（255 字节）：${rel}`);
}

function writeOctal(buf, offset, length, value) {
  const digits = value.toString(8).padStart(length - 1, '0');
  if (digits.length > length - 1) {
    throw new PackageError(`USTAR 八进制字段溢出：${value}`);
  }
  buf.write(digits, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function buildUstarHeader(rel, size, mode) {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  const { prefix, name } = splitUstarPath(rel);

  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0); // mtime = 0 (deterministic)
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header[156] = 0x30; // '0' regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) {
    header.write(prefix, 345, 155, 'utf8');
  }

  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    sum += header[i];
  }
  const chksumStr = sum.toString(8).padStart(6, '0');
  header.write(chksumStr, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

/**
 * Pack `sourceDir` into a cross-OS byte-deterministic POSIX USTAR `.tar.gz` archive.
 * Marks `executableRel` with mode `0o755` and all other files with `0o644`.
 */
export function packTarGzDir(sourceDir, targetPath, { executableRel = '' } = {}) {
  const files = collectFilesSorted(sourceDir);
  if (files.length === 0) {
    throw new PackageError(`待打包目录为空，无法创建 tar.gz：${sourceDir}`);
  }

  const chunks = [];
  for (const file of files) {
    const data = fs.readFileSync(file.fullPath);
    const mode = file.rel === executableRel ? 0o755 : 0o644;
    chunks.push(buildUstarHeader(file.rel, data.length, mode));
    if (data.length > 0) {
      chunks.push(data);
      const remainder = data.length % BLOCK_SIZE;
      if (remainder !== 0) {
        chunks.push(Buffer.alloc(BLOCK_SIZE - remainder, 0));
      }
    }
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));

  const tarBuffer = Buffer.concat(chunks);
  const gzBuffer = zlib.gzipSync(tarBuffer, { level: 6 });
  // Zero gzip MTIME (bytes 4..7) and stamp Unix OS byte (byte 9 = 0x03) for cross-OS determinism.
  gzBuffer[4] = 0;
  gzBuffer[5] = 0;
  gzBuffer[6] = 0;
  gzBuffer[7] = 0;
  gzBuffer[9] = 0x03;

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, gzBuffer);
}

function readCString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop++;
  return buf.subarray(start, stop).toString('utf8');
}

function parseOctal(buf, start, end) {
  const text = readCString(buf, start, end).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new PackageError(`tar 头部八进制字段无效：${text}`);
  }
  return Number.parseInt(text, 8);
}

function isZeroBlock(buf, offset) {
  for (let i = 0; i < BLOCK_SIZE; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

/**
 * Safely unpack a `.tar.gz` archive into `targetDir`.
 * Rejects symlinks, hardlinks, special files, invalid checksums, and unsafe paths.
 * Returns a `Map<string, number>` mapping normalized relative file paths to Unix mode bits.
 */
export function unpackTarGzSafe(archivePath, targetDir) {
  let rawGz;
  try {
    rawGz = fs.readFileSync(archivePath);
  } catch (err) {
    throw new PackageError(`打开 tar.gz 失败（${archivePath}）：${err.message}`);
  }
  let tarBuf;
  try {
    tarBuf = zlib.gunzipSync(rawGz);
  } catch (err) {
    throw new PackageError(`解压 tar.gz 失败（${archivePath}）：${err.message}`);
  }
  if (tarBuf.length % BLOCK_SIZE !== 0) {
    throw new PackageError(`tar 归档块对齐损坏：${archivePath}`);
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const modes = new Map();
  let offset = 0;

  while (offset + BLOCK_SIZE <= tarBuf.length) {
    if (isZeroBlock(tarBuf, offset)) {
      break;
    }

    const header = tarBuf.subarray(offset, offset + BLOCK_SIZE);
    const recordedSum = parseOctal(header, 148, 156);
    let computedSum = 0;
    for (let i = 0; i < BLOCK_SIZE; i++) {
      computedSum += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (computedSum !== recordedSum) {
      throw new PackageError(`tar 头部校验和不匹配（期望=${recordedSum}，实际=${computedSum}）`);
    }

    const name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 500);
    const rawPath = prefix ? `${prefix}/${name}` : name;
    const mode = parseOctal(header, 100, 108);
    const size = parseOctal(header, 124, 136);
    const typeflag = String.fromCharCode(header[156]);

    offset += BLOCK_SIZE;
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    if (offset + paddedSize > tarBuf.length) {
      throw new PackageError(`tar 条目数据越界：${rawPath}`);
    }
    const content = tarBuf.subarray(offset, offset + size);
    offset += paddedSize;

    const isRegular = typeflag === '0' || typeflag === '\0';
    const isDir = typeflag === '5';
    if (!isRegular && !isDir) {
      throw new PackageError(`压缩包含不允许的条目类型（${JSON.stringify(typeflag)}）：${rawPath}`);
    }

    const safe = safeArchiveEntryPath(rawPath, { rejectBackslash: false });
    if (!safe) continue;

    const dest = path.join(targetDir, ...safe.rel.split('/'));
    if (isDir || safe.isDir) {
      fs.mkdirSync(dest, { recursive: true });
      continue;
    }

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
    if (process.platform !== 'win32' && (mode & 0o111) !== 0) {
      fs.chmodSync(dest, 0o755);
    }
    modes.set(safe.rel, mode);
  }

  return modes;
}
