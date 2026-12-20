import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSafe } from '../utils/exec.js';

export interface CodexBinary {
  /** Executable to spawn. */
  command: string;
  /** Arguments that must precede the codex arguments (e.g. the script path when running via node). */
  prefixArgs: string[];
  /** Value to hand to the SDK's `codexPathOverride` (SDK spawns this directly). */
  sdkPath?: string;
  source: 'config' | 'bundled' | 'path';
}

/**
 * Resolves the official Codex CLI: explicit config path, then the copy bundled with the
 * `@openai/codex` dependency, then `codex` on PATH.
 */
export function resolveCodexBinary(configPath?: string): CodexBinary {
  if (configPath) return { command: configPath, prefixArgs: [], sdkPath: configPath, source: 'config' };
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve('@openai/codex/bin/codex.js');
    if (existsSync(pkg)) return { command: process.execPath, prefixArgs: [pkg], source: 'bundled' };
  } catch {
    /* fall through */
  }
  return {
    command: process.platform === 'win32' ? 'codex.cmd' : 'codex',
    prefixArgs: [],
    sdkPath: undefined,
    source: 'path',
  };
}

export async function codexVersion(bin: CodexBinary): Promise<string> {
  const r = await execFileSafe(bin.command, [...bin.prefixArgs, '--version'], { timeoutMs: 15000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `codex --version exited with ${r.code}`);
  return r.stdout.trim();
}
