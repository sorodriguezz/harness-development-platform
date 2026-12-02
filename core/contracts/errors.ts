// Typed errors. `code` is stable and maps to CLI exit codes; messages are for humans.

export type ErrorCode =
  | 'usage'
  | 'invalid-config'
  | 'not-found'
  | 'authorization-denied'
  | 'budget-exhausted'
  | 'budget-blocked'
  | 'governance-rejected'
  | 'provider-error'
  | 'cancelled'
  | 'conflict'
  | 'verification-failed'
  | 'verification-error'
  | 'internal';

export class HdpError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'HdpError';
    this.code = code;
    this.details = details;
  }
}

export type ProviderErrorKind =
  | 'binary-not-found'
  | 'not-configured'
  | 'timeout'
  | 'cancelled'
  | 'unparseable-output'
  | 'format-changed'
  | 'usage-limit'
  /** The provider was stopped between turns: it had used what the task still allowed. */
  | 'budget-cutoff'
  | 'api-error'
  | 'injected-failure';

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  /**
   * True only when the adapter can prove no tokens were consumed (e.g. the process never
   * started). Unknown usage is the default and keeps the reservation `uncertain`.
   */
  readonly usageKnownZero: boolean;
  readonly details: Record<string, unknown>;

  constructor(
    kind: ProviderErrorKind,
    message: string,
    options: { usageKnownZero?: boolean; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.usageKnownZero = options.usageKnownZero ?? false;
    this.details = options.details ?? {};
  }
}

export const EXIT_CODES: Record<ErrorCode, number> = {
  usage: 2,
  'invalid-config': 2,
  'not-found': 2,
  'authorization-denied': 3,
  'budget-exhausted': 4,
  'budget-blocked': 4,
  'governance-rejected': 6,
  'provider-error': 5,
  cancelled: 7,
  conflict: 8,
  'verification-failed': 9,
  'verification-error': 10,
  internal: 1,
};
