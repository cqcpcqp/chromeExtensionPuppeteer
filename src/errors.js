/**
 * Error types for chrome-pw.
 *
 * Every error has a stable `code` so callers (and AI tools) can branch on it
 * without parsing messages.
 */

export class ChromePwError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = this.constructor.name;
    this.code = options.code ?? 'CHROME_PW_ERROR';
    if (options.details !== undefined) this.details = options.details;
  }
}

/** An operation exceeded its timeout. */
export class TimeoutError extends ChromePwError {
  constructor(message, options = {}) {
    super(message, { code: 'TIMEOUT', ...options });
  }
}

/**
 * The capability cannot be provided without CDP (or is intentionally out of scope).
 * Thrown instead of silently hanging or returning a fake value.
 */
export class UnsupportedError extends ChromePwError {
  constructor(capability, reason = '') {
    super(
      `Unsupported capability: ${capability}${reason ? ` (${reason})` : ''}`,
      { code: 'UNSUPPORTED', details: { capability } },
    );
    this.capability = capability;
  }
}

/** A snapshot ref no longer points at a live element (page changed / navigated). */
export class StaleRefError extends ChromePwError {
  constructor(ref, options = {}) {
    super(`Element ref ${JSON.stringify(ref)} is stale or unknown; take a fresh snapshot.`, {
      code: 'STALE_REF',
      ...options,
    });
  }
}

/** The tab / page was closed before the operation completed. */
export class TargetClosedError extends ChromePwError {
  constructor(message = 'Target page or tab has been closed.', options = {}) {
    super(message, { code: 'TARGET_CLOSED', ...options });
  }
}

/** An element matched but is not actionable (hidden, disabled, covered, detached). */
export class ActionabilityError extends ChromePwError {
  constructor(message, options = {}) {
    super(message, { code: 'NOT_ACTIONABLE', ...options });
  }
}

/** Normalise anything thrown inside an injected page script into an Error. */
export function toError(value, fallback = 'Unknown error') {
  if (value instanceof Error) return value;
  if (value && typeof value === 'object' && typeof value.message === 'string') {
    const err = new ChromePwError(value.message);
    if (value.name) err.name = value.name;
    if (value.stack) err.stack = value.stack;
    return err;
  }
  return new ChromePwError(String(value ?? fallback));
}
