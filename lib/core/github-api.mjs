import fs from 'node:fs';
import { ConflictError, GitHubApiError, ValidationError, formatMissingIndexTokenError } from './errors.mjs';

const RETRYABLE_HTTP_STATUS = new Set([500, 502, 503, 504]);
const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_USER_AGENT = 'eucli-projects-release-workflows/1.0';
const DEFAULT_PROBE_TIMEOUT_MS = 15000;

function parseHttpByteLength(headers, status) {
  if (!headers || typeof headers.get !== 'function') return null;
  if (status === 206) {
    const contentRange = headers.get('content-range') || '';
    const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange.trim());
    if (!match) return null;
    const total = Number(match[1]);
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
  }
  const rawLength = (headers.get('content-length') || '').trim();
  if (!/^\d+$/.test(rawLength)) return null;
  const parsed = Number(rawLength);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function splitOwnerRepo(slug) {
  const [owner, repo] = String(slug || '').split('/');
  if (!owner || !repo) {
    throw new ValidationError(`无效的仓库标识：${slug}`);
  }
  return { owner, repo };
}

function encodeContentPath(filePath) {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function encodeTagRefPath(tag) {
  return tag
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Pure fetch() GitHub REST API client supporting dual tokens (releaseToken / indexToken)
 * and bounded retries on transient network / 5xx errors.
 */
export class GitHubApiClient {
  /**
   * @param {{
   *   releaseToken?: string,
   *   indexToken?: string,
   *   apiBaseUrl?: string,
   *   maxRetries?: number,
   *   retryDelayMs?: number,
   *   probeAssetUrl?: ((url: string, options?: { timeoutMs?: number }) => Promise<object>) | null,
   * }} [options]
   */
  constructor({
    releaseToken = process.env.RELEASE_TOKEN || process.env.GITHUB_TOKEN || '',
    indexToken = process.env.INDEX_REPO_TOKEN || process.env.INDEX_TOKEN || '',
    apiBaseUrl = process.env.GITHUB_API_URL || DEFAULT_API_BASE_URL,
    maxRetries = 4,
    retryDelayMs = 400,
    probeAssetUrl = null,
  } = {}) {
    this.releaseToken = releaseToken.trim();
    this.indexToken = indexToken.trim();
    this.apiBaseUrl = apiBaseUrl.replace(/\/+$/, '');
    this.maxRetries = Math.max(1, maxRetries);
    this.retryDelayMs = Math.max(0, retryDelayMs);
    if (typeof probeAssetUrl === 'function') {
      this.probeAssetUrl = probeAssetUrl;
    }
  }

  hasReleaseToken() {
    return this.releaseToken.length > 0;
  }

  hasIndexWriteToken(releaseRepo, indexRepo) {
    if (this.indexToken.length > 0) return true;
    return releaseRepo === indexRepo && this.releaseToken.length > 0;
  }

  resolveIndexWriteToken(releaseRepo, indexRepo) {
    if (this.indexToken.length > 0) return this.indexToken;
    if (releaseRepo === indexRepo && this.releaseToken.length > 0) return this.releaseToken;
    throw new ValidationError(formatMissingIndexTokenError(releaseRepo, indexRepo));
  }

  async request(url, { method = 'GET', token = '', headers = {}, body = undefined, acceptStatuses = [] } = {}) {
    let lastError;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      const reqHeaders = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': DEFAULT_USER_AGENT,
        ...headers,
      };
      if (token) {
        reqHeaders.Authorization = `Bearer ${token}`;
      }

      let response;
      try {
        response = await fetch(url, { method, headers: reqHeaders, body });
      } catch (err) {
        lastError = new GitHubApiError(`请求 GitHub API 失败（${method} ${url}）：${err.message}`, {
          status: 0,
          retryable: true,
        });
        if (attempt < this.maxRetries) {
          await sleep(this.retryDelayMs * attempt);
          continue;
        }
        throw lastError;
      }

      const rawText = await response.text();
      if (response.ok || acceptStatuses.includes(response.status)) {
        let json = null;
        if (rawText) {
          try {
            json = JSON.parse(rawText);
          } catch {
            json = null;
          }
        }
        return { status: response.status, json, text: rawText };
      }

      if (response.status === 409) {
        throw new ConflictError(`GitHub API 写入冲突（HTTP 409）：${rawText}`, rawText);
      }

      const retryable = RETRYABLE_HTTP_STATUS.has(response.status);
      lastError = new GitHubApiError(
        `GitHub API 错误（HTTP ${response.status} ${method} ${url}）：${rawText.slice(0, 400)}`,
        { status: response.status, retryable, body: rawText },
      );
      if (retryable && attempt < this.maxRetries) {
        await sleep(this.retryDelayMs * attempt);
        continue;
      }
      throw lastError;
    }
    throw lastError;
  }

  async getReleaseByTag(repoSlug, tag) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`;
    const res = await this.request(url, {
      method: 'GET',
      token: this.releaseToken,
      acceptStatuses: [404],
    });
    return res.status === 404 ? null : res.json;
  }

  async createRelease(repoSlug, { tag, name, body }) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/releases`;
    const res = await this.request(url, {
      method: 'POST',
      token: this.releaseToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: tag,
        name,
        body,
        draft: false,
        prerelease: false,
      }),
    });
    return res.json;
  }

  async deleteRelease(repoSlug, releaseId) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/releases/${releaseId}`;
    await this.request(url, {
      method: 'DELETE',
      token: this.releaseToken,
      acceptStatuses: [404],
    });
  }

  async deleteTagRef(repoSlug, tag) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/git/refs/tags/${encodeTagRefPath(tag)}`;
    await this.request(url, {
      method: 'DELETE',
      token: this.releaseToken,
      acceptStatuses: [404, 422],
    });
  }

  async uploadReleaseAsset(release, { fileName, filePath, sizeBytes }) {
    const baseUploadUrl = String(release.upload_url || '').replace(/\{[^}]*\}$/, '');
    if (!baseUploadUrl) {
      throw new GitHubApiError('Release 响应缺少 upload_url');
    }
    const url = `${baseUploadUrl}?name=${encodeURIComponent(fileName)}`;
    const payload = fs.readFileSync(filePath);
    const res = await this.request(url, {
      method: 'POST',
      token: this.releaseToken,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(sizeBytes ?? payload.length),
      },
      body: payload,
    });
    return res.json;
  }

  async deleteReleaseAsset(repoSlug, assetId) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/releases/assets/${assetId}`;
    await this.request(url, {
      method: 'DELETE',
      token: this.releaseToken,
      acceptStatuses: [404],
    });
  }

  /**
   * Read a UTF-8 file from a GitHub repository via Contents API.
   * For public index reads during dry-run when `indexToken` is absent, tries `releaseToken`
   * and falls back cleanly to an unauthenticated GET if cross-repo token auth is rejected.
   */
  async getRepoFile(repoSlug, filePath, branch, { allowAnonymous = false } = {}) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/contents/${encodeContentPath(filePath)}?ref=${encodeURIComponent(branch)}`;

    const primaryToken = this.indexToken || this.releaseToken;
    const doFetch = async (token) => {
      const res = await this.request(url, {
        method: 'GET',
        token,
        acceptStatuses: [404],
      });
      if (res.status === 404) return null;
      if (!res.json || typeof res.json.content !== 'string') {
        throw new GitHubApiError(`远端索引文件响应无效：${repoSlug}/${filePath}`);
      }
      const decoded = Buffer.from(res.json.content.replace(/\s+/g, ''), 'base64').toString('utf8');
      return { sha: res.json.sha, content: decoded };
    };

    try {
      const result = await doFetch(primaryToken);
      if (result !== null) return result;
      // When reading another public repo with a scoped GITHUB_TOKEN, GitHub may return 404 or 403.
      if (allowAnonymous && !this.indexToken && primaryToken) {
        return await doFetch('');
      }
      return null;
    } catch (err) {
      if (
        allowAnonymous &&
        !this.indexToken &&
        primaryToken &&
        err instanceof GitHubApiError &&
        (err.status === 401 || err.status === 403)
      ) {
        return await doFetch('');
      }
      throw err;
    }
  }

  async putRepoFile(repoSlug, filePath, branch, message, content, sha, { releaseRepo = repoSlug } = {}) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const token = this.resolveIndexWriteToken(releaseRepo, repoSlug);
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/contents/${encodeContentPath(filePath)}`;
    const payload = {
      message,
      content: Buffer.from(content, 'utf8').toString('base64'),
      branch,
    };
    if (sha) payload.sha = sha;

    const res = await this.request(url, {
      method: 'PUT',
      token,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.json?.commit?.html_url || '';
  }

  async deleteRepoFile(repoSlug, filePath, branch, message, sha, { releaseRepo = repoSlug } = {}) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const token = this.resolveIndexWriteToken(releaseRepo, repoSlug);
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/contents/${encodeContentPath(filePath)}`;
    const res = await this.request(url, {
      method: 'DELETE',
      token,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, sha, branch }),
    });
    return res.json?.commit?.html_url || '';
  }

  async getRepoJsonWithFallback(url, { allowAnonymous = false } = {}) {
    const primaryToken = this.indexToken || this.releaseToken;
    try {
      const res = await this.request(url, { method: 'GET', token: primaryToken });
      return res.json;
    } catch (err) {
      if (
        allowAnonymous &&
        !this.indexToken &&
        primaryToken &&
        err instanceof GitHubApiError &&
        (err.status === 401 || err.status === 403 || err.status === 404)
      ) {
        const res = await this.request(url, { method: 'GET', token: '' });
        return res.json;
      }
      throw err;
    }
  }

  /**
   * List GitHub Releases on a repository (used e.g. to assert 0 releases on a pure index repo).
   */
  async listReleases(repoSlug, { perPage = 1, allowAnonymous = false } = {}) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const limit = Math.max(1, Math.min(100, Number(perPage) || 1));
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/releases?per_page=${limit}`;
    const data = await this.getRepoJsonWithFallback(url, { allowAnonymous });
    if (!Array.isArray(data)) {
      throw new GitHubApiError(`查询仓库 Releases 响应无效：${repoSlug}`);
    }
    return data;
  }

  /**
   * List Git Tags on a repository (used e.g. to assert 0 tags on a pure index repo).
   */
  async listTags(repoSlug, { perPage = 1, allowAnonymous = false } = {}) {
    const { owner, repo } = splitOwnerRepo(repoSlug);
    const limit = Math.max(1, Math.min(100, Number(perPage) || 1));
    const url = `${this.apiBaseUrl}/repos/${owner}/${repo}/tags?per_page=${limit}`;
    const data = await this.getRepoJsonWithFallback(url, { allowAnonymous });
    if (!Array.isArray(data)) {
      throw new GitHubApiError(`查询仓库 Tags 响应无效：${repoSlug}`);
    }
    return data;
  }

  /**
   * Probe a release asset download URL for HTTP 2xx reachability and exact byte length.
   * Sends HTTP HEAD with redirect following; falls back cleanly to GET with `Range: bytes=0-0`
   * ONLY when the server responds with HTTP 405 or 403 to HEAD.
   */
  async probeAssetUrl(url, { timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {}) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
      throw new ValidationError(`无效的资产探测 URL：${url}`);
    }
    const targetUrl = url.trim();
    const effectiveTimeout = Math.max(1000, Number(timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS);

    let lastError;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        let method = 'HEAD';
        let response = await fetch(targetUrl, {
          method: 'HEAD',
          redirect: 'follow',
          headers: { 'User-Agent': DEFAULT_USER_AGENT },
          signal: AbortSignal.timeout(effectiveTimeout),
        });
        await response.body?.cancel().catch(() => {});

        if (response.status === 405 || response.status === 403) {
          method = 'GET';
          response = await fetch(targetUrl, {
            method: 'GET',
            redirect: 'follow',
            headers: {
              'User-Agent': DEFAULT_USER_AGENT,
              Range: 'bytes=0-0',
            },
            signal: AbortSignal.timeout(effectiveTimeout),
          });
          await response.body?.cancel().catch(() => {});
        }

        if (RETRYABLE_HTTP_STATUS.has(response.status) && attempt < this.maxRetries) {
          await sleep(this.retryDelayMs * attempt);
          continue;
        }

        return {
          url: targetUrl,
          finalUrl: response.url || targetUrl,
          status: response.status,
          ok: response.ok,
          method,
          contentLength: parseHttpByteLength(response.headers, response.status),
        };
      } catch (err) {
        lastError = new GitHubApiError(`探测资产下载链接失败（${targetUrl}）：${err.message}`, {
          status: 0,
          retryable: true,
        });
        if (attempt < this.maxRetries) {
          await sleep(this.retryDelayMs * attempt);
          continue;
        }
        throw lastError;
      }
    }
    throw lastError;
  }
}
