import type { ProviderId, SandboxMode } from '../config/index.js';
import type { ErrorCode } from '../utils/errors.js';

export interface ProviderUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

export type ProviderEvent =
  | { type: 'thread.started'; threadId: string }
  | { type: 'turn.started' }
  | { type: 'message'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'command'; command: string; status: string; exitCode?: number; output?: string }
  | { type: 'file_change'; changes: Array<{ path: string; kind: string }>; status: string }
  | { type: 'usage'; usage: ProviderUsage }
  | { type: 'warning'; message: string }
  | { type: 'error'; message: string };

export interface ProviderRunRequest {
  cwd: string;
  prompt: string;
  /** Provider-native conversation id (Codex thread id) to resume. */
  threadId?: string;
  model?: string;
  /** Free-form on purpose: valid values come from the live model catalog, not a hard-coded list. */
  reasoningEffort?: string;
  sandbox: SandboxMode;
  approval: 'never' | 'on-request' | 'untrusted' | 'on-failure';
  networkAccess: boolean;
  additionalDirs?: string[];
  outputSchema?: Record<string, unknown>;
  signal: AbortSignal;
  onEvent: (e: ProviderEvent) => void;
}

export interface ProviderRunResult {
  threadId?: string;
  finalResponse: string;
  usage?: ProviderUsage;
  commands: Array<{ command: string; exitCode?: number; status: string }>;
  /** File changes reported by the provider (authoritative list comes from git snapshots). */
  reportedChanges: Array<{ path: string; kind: string }>;
}

export interface ProviderCapabilities {
  id: ProviderId;
  experimental: boolean;
  streaming: boolean;
  resume: boolean;
  outputSchema: boolean;
  /** Approval policies other than "never" that can be honoured in headless mode. */
  approvalPolicies: string[];
  networkControl: boolean;
  additionalDirs: boolean;
  cancellation: boolean;
}

export interface ProviderProbe {
  available: boolean;
  version?: string;
  reason?: string;
  binary?: string;
}

/** Thrown by providers. `started` tells whether the model may already have acted. */
export class ProviderError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly opts: { started: boolean; retryable?: boolean; threadId?: string } = { started: false },
  ) {
    super(message);
    this.name = 'ProviderError';
  }
  get started(): boolean {
    return this.opts.started;
  }
}

export interface AgentProvider {
  readonly id: ProviderId;
  readonly experimental: boolean;
  capabilities(): ProviderCapabilities;
  probe(): Promise<ProviderProbe>;
  /** Throws HelperError(UNSUPPORTED_PARAMETER) for parameters this provider cannot honour. */
  validate(
    req: Pick<
      ProviderRunRequest,
      'approval' | 'networkAccess' | 'additionalDirs' | 'outputSchema' | 'threadId'
    >,
  ): void;
  run(req: ProviderRunRequest): Promise<ProviderRunResult>;
  dispose?(): Promise<void>;
}

/** Maps provider failure text to a stable error code (rate limits must never be retried in a loop). */
export function classifyFailure(message: string): { code: ErrorCode; retryable: boolean } {
  const m = message.toLowerCase();
  if (/usage limit|rate.?limit|too many requests|quota|429|try again (in|at|after)/.test(m))
    return { code: 'RATE_LIMITED', retryable: true };
  if (/not logged in|log in|login|unauthori[sz]ed|401|authentication|auth required|sign in/.test(m))
    return { code: 'AUTH_REQUIRED', retryable: false };
  if (/enoent|not found.*codex|spawn .* enoent/.test(m))
    return { code: 'PROVIDER_UNAVAILABLE', retryable: false };
  return { code: 'PROVIDER_FAILED', retryable: false };
}
