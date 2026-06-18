/**
 * Structured logger — all output is newline-delimited JSON.
 *
 * CloudWatch Logs Insights query example:
 *   fields @timestamp, level, msg, documentId, durationMs
 *   | filter level = "ERROR"
 *   | sort @timestamp desc
 *   | limit 20
 *
 * Every log line is a single JSON object, which CloudWatch automatically
 * indexes. This lets you query by any field — no regex parsing needed.
 */

type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const LEVEL_ORDER: Record<LogLevel, number> = {
  DEBUG: 0,
  INFO:  1,
  WARN:  2,
  ERROR: 3,
};

const MIN_LEVEL = (process.env.LOG_LEVEL ?? 'INFO') as LogLevel;

function emit(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[MIN_LEVEL]) return;
  process.stdout.write(
    JSON.stringify({ level, msg, ts: new Date().toISOString(), ...meta }) + '\n',
  );
}

export const logger = {
  debug: (msg: string, meta?: Record<string, unknown>) => emit('DEBUG', msg, meta),
  info:  (msg: string, meta?: Record<string, unknown>) => emit('INFO',  msg, meta),
  warn:  (msg: string, meta?: Record<string, unknown>) => emit('WARN',  msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => emit('ERROR', msg, meta),
};
