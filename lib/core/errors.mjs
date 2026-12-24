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
