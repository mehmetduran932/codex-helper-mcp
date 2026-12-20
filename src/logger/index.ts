import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { redactDeep } from '../security/redact.js';

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level | 'silent', number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

export interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  child(ctx: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level: Level | 'silent';
  /** Optional directory for a persistent JSONL log file. */
  dir?: string;
  base?: Record<string, unknown>;
  /** Test hook. */
  sink?: (line: string) => void;
}

/**
 * Structured JSON logger. Writes to stderr only: stdout is reserved for the MCP STDIO protocol.
 * Every record is passed through credential redaction.
 */
export function createLogger(opts: LoggerOptions): Logger {
  let filePath: string | undefined;
  if (opts.dir) {
    try {
      mkdirSync(opts.dir, { recursive: true });
      filePath = join(opts.dir, 'server.log');
    } catch {
      filePath = undefined;
    }
  }
  const emit = (level: Level, msg: string, ctx?: Record<string, unknown>): void => {
    if (ORDER[level] < ORDER[opts.level]) return;
    const line = JSON.stringify(
      redactDeep({ ts: new Date().toISOString(), level, msg, ...opts.base, ...ctx }),
    );
    if (opts.sink) opts.sink(line);
    else process.stderr.write(line + '\n');
    if (filePath) {
      try {
        appendFileSync(filePath, line + '\n');
      } catch {
        /* logging must never throw */
      }
    }
  };
  const make = (base: Record<string, unknown>): Logger => ({
    debug: (m, c) => emit('debug', m, { ...base, ...c }),
    info: (m, c) => emit('info', m, { ...base, ...c }),
    warn: (m, c) => emit('warn', m, { ...base, ...c }),
    error: (m, c) => emit('error', m, { ...base, ...c }),
    child: (c) => make({ ...base, ...c }),
  });
  return make({});
}

export const silentLogger: Logger = createLogger({ level: 'silent' });
