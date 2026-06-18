/**
 * Typed error classes for the DocPlatform pipeline.
 *
 * Why typed errors?
 *   - Step Functions Catch blocks can match on error type string
 *   - CloudWatch alarms can filter by error class
 *   - Avoids leaking internal stack traces to API clients
 */

/** Base class: always has a machine-readable code */
export class DocPlatformError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;

  constructor(message: string, code: string, retryable = false) {
    super(message);
    this.name   = code;           // Used by Step Functions error matching
    this.code   = code;
    this.retryable = retryable;
    Error.captureStackTrace?.(this, this.constructor);
  }
}

/** File type or size rejected before processing starts */
export class ValidationError extends DocPlatformError {
  constructor(message: string) {
    super(message, 'ValidationError', false); // Never retryable
  }
}

/** Textract or Comprehend returned an unexpected response */
export class ExtractionError extends DocPlatformError {
  constructor(message: string, retryable = true) {
    super(message, 'ExtractionError', retryable);
  }
}

/** DynamoDB conditional check failed — expected state mismatch */
export class StateConflictError extends DocPlatformError {
  constructor(message: string) {
    super(message, 'StateConflictError', false);
  }
}

/** Safe serialiser: strips stack traces, keeps code + message */
export function serializeError(err: unknown): { code: string; message: string } {
  if (err instanceof DocPlatformError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof Error) {
    return { code: err.name ?? 'Error', message: err.message };
  }
  return { code: 'UnknownError', message: String(err) };
}
