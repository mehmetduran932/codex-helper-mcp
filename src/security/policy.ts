import type { Config, SandboxMode } from '../config/index.js';
import { SANDBOX_MODES } from '../config/index.js';
import { HelperError } from '../utils/errors.js';

export type ToolCategory = 'advisory' | 'review' | 'development' | 'system';

export interface PolicyRequest {
  category: ToolCategory;
  /** Sandbox a tool needs by default (advisory/review = read-only). */
  defaultSandbox: SandboxMode;
  requestedSandbox?: SandboxMode;
  requestedApproval?: string;
  requestedNetwork?: boolean;
}

export interface ResolvedPolicy {
  sandbox: SandboxMode;
  approval: 'never' | 'on-request' | 'untrusted' | 'on-failure';
  network: boolean;
  warnings: string[];
}

const rank = (m: SandboxMode): number => SANDBOX_MODES.indexOf(m);

/**
 * Computes the effective execution policy. Client input may only tighten the server policy:
 * advisory and review tools are always read-only, nothing may exceed config.maxSandbox, and
 * network access requires server-level opt-in.
 */
export function resolvePolicy(
  req: PolicyRequest,
  config: Pick<Config, 'maxSandbox' | 'allowNetwork'>,
): ResolvedPolicy {
  const warnings: string[] = [];
  const readOnlyOnly = req.category === 'advisory' || req.category === 'review' || req.category === 'system';
  const wanted = req.requestedSandbox ?? req.defaultSandbox;

  if (readOnlyOnly && wanted !== 'read-only') {
    throw new HelperError(
      'POLICY_VIOLATION',
      `${req.category} tools run read-only; sandboxMode "${wanted}" is not permitted here.`,
    );
  }
  if (rank(wanted) > rank(config.maxSandbox)) {
    throw new HelperError(
      'POLICY_VIOLATION',
      `sandboxMode "${wanted}" exceeds the server limit "${config.maxSandbox}" (CODEX_HELPER_MAX_SANDBOX).`,
    );
  }
  if (req.requestedNetwork && !config.allowNetwork) {
    throw new HelperError(
      'POLICY_VIOLATION',
      'Network access is disabled on this server (CODEX_HELPER_ALLOW_NETWORK=false).',
    );
  }
  const approval = (req.requestedApproval ?? 'never') as ResolvedPolicy['approval'];
  if (!['never', 'on-request', 'untrusted', 'on-failure'].includes(approval)) {
    throw new HelperError('INVALID_INPUT', `Unknown approvalPolicy "${req.requestedApproval}"`);
  }
  if (wanted === 'danger-full-access') warnings.push('danger-full-access: Codex runs without a sandbox.');
  return {
    sandbox: wanted,
    approval,
    network: Boolean(req.requestedNetwork) && wanted !== 'read-only',
    warnings,
  };
}

const DESTRUCTIVE = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b/i,
  /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|push\s+(-f|--force)|checkout\s+--\s|stash\s+(drop|clear))/i,
  /\bmkfs\b|\bdd\s+if=|:\(\)\s*\{/i,
  /\bchmod\s+-R\s+777\s+\//i,
];

/** Heuristic guard used for commands we are asked to run (e.g. codex_run_tests custom command). */
export function isDestructiveCommand(cmd: string): boolean {
  return DESTRUCTIVE.some((re) => re.test(cmd));
}
