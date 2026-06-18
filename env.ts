/**
 * Runtime environment variable validator.
 *
 * Called once at module initialisation (outside the handler) so a bad
 * deployment fails immediately at cold start rather than silently at runtime.
 *
 * Usage:
 *   import { requireEnv } from '../shared/env';
 *   const TABLE_NAME = requireEnv('TABLE_NAME');
 */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    // Throwing at module load time crashes the Lambda init phase,
    // which surfaces as an INIT_ERROR in CloudWatch — much easier to debug
    // than a TypeError: Cannot read properties of undefined at runtime.
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

/**
 * Optional env with typed default.
 */
export function optionalEnv(name: string, defaultValue: string): string {
  return process.env[name] ?? defaultValue;
}
