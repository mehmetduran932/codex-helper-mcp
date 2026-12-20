export type ErrorCode =
  | 'INVALID_INPUT'
  | 'POLICY_VIOLATION'
  | 'PATH_NOT_ALLOWED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'UNSUPPORTED_PARAMETER'
  | 'PROVIDER_UNAVAILABLE'
  | 'AUTH_REQUIRED'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'PROVIDER_FAILED'
  | 'GIT_ERROR'
  | 'INTERNAL';

/** Error with a stable machine-readable code that is surfaced to MCP clients. */
export class HelperError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HelperError';
  }
}

export function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
