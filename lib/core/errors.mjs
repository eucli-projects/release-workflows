/**
 * Typed fail-fast error hierarchy for the release engine.
 */

export class ReleaseError extends Error {
  /**
   * @param {string} message
   * @param {string} [code='RELEASE_ERROR']
   */
  constructor(message, code = 'RELEASE_ERROR') {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class ValidationError extends ReleaseError {
  constructor(message) {
    super(message, 'VALIDATION_ERROR');
  }
}

export class ManifestError extends ReleaseError {
  constructor(message) {
    super(message, 'MANIFEST_ERROR');
  }
}

export class PackageError extends ReleaseError {
  constructor(message) {
    super(message, 'PACKAGE_ERROR');
  }
}

export class VerifyError extends ReleaseError {
  constructor(message) {
    super(message, 'VERIFY_ERROR');
  }
}

export class IndexError extends ReleaseError {
  constructor(message) {
    super(message, 'INDEX_ERROR');
  }
}

export class GitHubApiError extends ReleaseError {
  /**
   * @param {string} message
   * @param {{ status?: number, retryable?: boolean, body?: string }} [options]
   */
  constructor(message, { status = 0, retryable = false, body = '' } = {}) {
    super(message, 'GITHUB_API_ERROR');
    this.status = status;
    this.retryable = retryable;
    this.body = body;
  }
}

export class ConflictError extends GitHubApiError {
  constructor(message, body = '') {
    super(message, { status: 409, retryable: false, body });
    this.code = 'CONFLICT_ERROR';
  }
}

/**
 * Build a self-guided, fail-fast diagnostic error when `INDEX_REPO_TOKEN` is missing
 * for a cross-repo index write. Distinguishes:
 * - Case A: calling repo lives outside the target index organization (guides any AI/operator
 *   to transfer the repo into the target organization via `gh api` so it inherits org secrets).
 * - Case B: calling repo is already inside the target organization (guides checking org-level
 *   Actions secret configuration and public repository visibility).
 */
export function formatMissingIndexTokenError(releaseRepo, indexRepo) {
  const [releaseOwner = '', releaseName = ''] = String(releaseRepo || '').split('/');
  const [indexOwner = ''] = String(indexRepo || '').split('/');

  if (
    releaseOwner &&
    indexOwner &&
    releaseOwner.toLowerCase() !== indexOwner.toLowerCase()
  ) {
    return [
      '缺少跨仓索引写权限密钥 INDEX_REPO_TOKEN！',
      `[根因诊断] 当前发布仓库 ${releaseRepo} 归属于 "${releaseOwner}"，不在目标索引组织 "${indexOwner}" 名下，因此无法自动继承组织级全局密钥 INDEX_REPO_TOKEN（GitHub 仅对组织内公开仓库自动共享组织全局密钥）。`,
      `[自救指南] 请使用 GitHub CLI 将本仓库一键转移至 "${indexOwner}" 组织（提交历史、标签与已发布制品均自动保留）：`,
      `  gh api -X POST repos/${releaseRepo}/transfer -f new_owner=${indexOwner}`,
      `  git remote set-url origin https://github.com/${indexOwner}/${releaseName}.git`,
      '转移完成后无需在仓库内单独配置任何密钥，直接重新触发本工作流即可通过！',
    ].join('\n');
  }

  return [
    '缺少跨仓索引写权限密钥 INDEX_REPO_TOKEN！',
    `[根因诊断] 当前仓库 ${releaseRepo} 已归属组织 "${indexOwner || releaseOwner}"，但本次运行未获取到组织级全局密钥 INDEX_REPO_TOKEN。`,
    '[自救指南] 请检查以下两项配置：',
    `  1) 组织 ${indexOwner || releaseOwner} 的 Settings -> Secrets and variables -> Actions 中是否已创建全局密钥 INDEX_REPO_TOKEN（Fine-Grained PAT，Resource owner 选 ${indexOwner || releaseOwner}，仅授权纯索引仓 Contents: Read and write）；`,
    '  2) 该密钥的仓库访问策略是否覆盖本仓库（All public repositories 或 Selected repositories 已勾选本仓），且本仓库可见性为 Public（GitHub Free 组织全局密钥仅对公开仓生效）。',
  ].join('\n');
}
