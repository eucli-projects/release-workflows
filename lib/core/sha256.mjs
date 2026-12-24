import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PackageError, VerifyError } from './errors.mjs';

export const CHECKSUMS_FILE_NAME = 'SHA256SUMS.txt';

/**
 * Compute lowercase hex SHA-256 of a Buffer.
 */
export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Compute lowercase hex SHA-256 of a file.
 */
export function sha256File(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } catch (err) {
    throw new PackageError(`读取文件计算 SHA-256 失败（${filePath}）：${err.message}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Collect metadata facts about a non-empty artifact file.
 * @returns {{ path: string, fileName: string, sizeBytes: number, sha256: string }}
 */
export function artifactFacts(artifactPath) {
  if (typeof artifactPath !== 'string' || !artifactPath.trim()) {
    throw new PackageError('缺少成品路径');
  }
  const resolved = path.resolve(artifactPath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new PackageError(`成品文件不存在：${resolved}`);
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new PackageError(`成品必须是非空文件：${resolved}`);
  }
  return {
    path: resolved,
    fileName: path.basename(resolved),
    sizeBytes: stat.size,
    sha256: sha256File(resolved),
  };
}

/**
 * Format GNU coreutils `SHA256SUMS.txt` content (`<sha256>  <fileName>\n`).
 */
export function formatChecksums(artifacts) {
  return artifacts.map((item) => `${item.sha256}  ${item.fileName}\n`).join('');
}

/**
 * Verify a `SHA256SUMS.txt` file against an exact list of expected artifact facts.
 */
export function verifyChecksumsFile(checksumsPath, expectedArtifacts) {
  let text;
  try {
    text = fs.readFileSync(checksumsPath, 'utf8');
  } catch (err) {
    throw new VerifyError(`读取校验清单失败（${checksumsPath}）：${err.message}`);
  }

  const parsed = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const sep = line.indexOf('  ');
    if (sep === -1) {
      throw new VerifyError(
        `${CHECKSUMS_FILE_NAME} 第 ${i + 1} 行格式无效（期望 '<sha256>  <filename>'）：${line}`,
      );
    }
    const digest = line.slice(0, sep).trim().toLowerCase();
    const fileName = line.slice(sep + 2).trim();
    if (!/^[0-9a-f]{64}$/.test(digest)) {
      throw new VerifyError(`${CHECKSUMS_FILE_NAME} 第 ${i + 1} 行 SHA-256 摘要无效：${digest}`);
    }
    if (!fileName) {
      throw new VerifyError(`${CHECKSUMS_FILE_NAME} 第 ${i + 1} 行文件名为空`);
    }
    if (parsed.has(fileName)) {
      throw new VerifyError(`${CHECKSUMS_FILE_NAME} 包含重复条目：${fileName}`);
    }
    parsed.set(fileName, digest);
  }

  if (parsed.size !== expectedArtifacts.length) {
    throw new VerifyError(
      `${CHECKSUMS_FILE_NAME} 条目数量不符：期望 ${expectedArtifacts.length} 条，实际 ${parsed.size} 条`,
    );
  }

  for (const item of expectedArtifacts) {
    const recorded = parsed.get(item.fileName);
    if (!recorded) {
      throw new VerifyError(`${CHECKSUMS_FILE_NAME} 缺少条目：${item.fileName}`);
    }
    if (recorded !== item.sha256) {
      throw new VerifyError(
        `${CHECKSUMS_FILE_NAME} 中 ${item.fileName} 的摘要不匹配（清单=${recorded}，实际=${item.sha256}）`,
      );
    }
  }
}
