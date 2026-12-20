import { z } from 'zod';
import { execFileSafe } from '../utils/exec.js';
import type { CodexBinary } from './codex-binary.js';

export interface AuthStatus {
  loggedIn: boolean;
  method: 'chatgpt' | 'api-key' | 'unknown' | 'none';
  message: string;
  hint?: string;
}

/**
 * Uses the official `codex login status` command only. Credentials are never read or copied by this server;
 * the status text is reduced to a first line and scrubbed of anything token-like.
 */
export async function authStatus(bin: CodexBinary): Promise<AuthStatus> {
  const r = await execFileSafe(bin.command, [...bin.prefixArgs, 'login', 'status'], { timeoutMs: 20_000 });
  const text = `${r.stdout}\n${r.stderr}`.trim();
  const line = (text.split('\n').find((l) => l.trim()) ?? '')
    .replace(/[A-Za-z0-9_-]{24,}/g, '[redacted]')
    .slice(0, 200);
  const notLoggedIn = /not logged in/i.test(text);
  if (r.code === 0 && !notLoggedIn) {
    const method = /chatgpt/i.test(text) ? 'chatgpt' : /api key/i.test(text) ? 'api-key' : 'unknown';
    return { loggedIn: true, method, message: line || 'Logged in' };
  }
  return {
    loggedIn: false,
    method: 'none',
    message: line || `codex login status exited with ${r.code}`,
    hint: 'Run `codex login` in a terminal and sign in with your ChatGPT account, then retry.',
  };
}

const modelCatalogSchema = z.object({
  models: z.array(
    z.object({
      slug: z.string(),
      display_name: z.string().optional(),
      description: z.string().nullable().optional(),
      default_reasoning_level: z.string().nullable().optional(),
      supported_reasoning_levels: z
        .array(z.object({ effort: z.string(), description: z.string().optional() }))
        .optional(),
      visibility: z.string().optional(),
      priority: z.number().optional(),
    }),
  ),
});

export interface ModelInfo {
  id: string;
  displayName: string;
  description?: string;
  defaultReasoningEffort?: string;
  reasoningEfforts: string[];
  visibility?: string;
}

/** Live model catalog from the installed Codex CLI (`codex debug models`); nothing is hard-coded. */
export async function listModels(bin: CodexBinary, includeHidden = false): Promise<ModelInfo[]> {
  const r = await execFileSafe(bin.command, [...bin.prefixArgs, 'debug', 'models'], {
    timeoutMs: 30_000,
    maxBytes: 32 * 1024 * 1024,
  });
  if (r.code !== 0)
    throw new Error(r.stderr.trim().slice(0, 300) || `codex debug models exited with ${r.code}`);
  const parsed = modelCatalogSchema.parse(JSON.parse(r.stdout));
  return parsed.models
    .filter((m) => includeHidden || (m.visibility ?? 'list') === 'list')
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
    .map((m) => ({
      id: m.slug,
      displayName: m.display_name ?? m.slug,
      description: m.description ?? undefined,
      defaultReasoningEffort: m.default_reasoning_level ?? undefined,
      reasoningEfforts: (m.supported_reasoning_levels ?? []).map((l) => l.effort),
      visibility: m.visibility,
    }));
}
