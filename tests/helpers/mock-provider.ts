import type {
  AgentProvider,
  ProviderCapabilities,
  ProviderProbe,
  ProviderRunRequest,
  ProviderRunResult,
} from '../../src/providers/types.js';
import { ProviderError } from '../../src/providers/types.js';

export type MockScript = (
  req: ProviderRunRequest,
  call: number,
) => Promise<Partial<ProviderRunResult> | void> | Partial<ProviderRunResult> | void;

/** Deterministic stand-in for Codex used by every test that must not hit a real model. */
export class MockProvider implements AgentProvider {
  readonly experimental = false;
  readonly calls: ProviderRunRequest[] = [];
  concurrent = 0;
  maxConcurrent = 0;
  private n = 0;

  constructor(
    readonly id: 'codex-sdk' | 'codex-cli' = 'codex-sdk',
    public script: MockScript = () => ({ finalResponse: 'mock answer' }),
    public available = true,
  ) {}

  capabilities(): ProviderCapabilities {
    return {
      id: this.id,
      experimental: false,
      streaming: true,
      resume: true,
      outputSchema: true,
      approvalPolicies: ['never', 'on-request', 'untrusted', 'on-failure'],
      networkControl: true,
      additionalDirs: true,
      cancellation: true,
    };
  }
  async probe(): Promise<ProviderProbe> {
    return this.available
      ? { available: true, version: 'mock-1.0' }
      : { available: false, reason: 'mock unavailable' };
  }
  validate(): void {
    /* accepts everything */
  }
  async run(req: ProviderRunRequest): Promise<ProviderRunResult> {
    if (!this.available)
      throw new ProviderError('PROVIDER_UNAVAILABLE', 'mock unavailable', { started: false });
    this.calls.push(req);
    const call = ++this.n;
    this.concurrent++;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent);
    try {
      const abort = new Promise<never>((_, rej) => {
        if (req.signal.aborted) rej(new ProviderError('CANCELLED', 'aborted', { started: true }));
        req.signal.addEventListener(
          'abort',
          () => rej(new ProviderError('CANCELLED', 'aborted', { started: true })),
          { once: true },
        );
      });
      const out = await Promise.race([Promise.resolve(this.script(req, call)), abort]);
      const threadId = req.threadId ?? `thread-${call}`;
      req.onEvent({ type: 'thread.started', threadId });
      return {
        threadId,
        finalResponse: 'mock answer',
        commands: [],
        reportedChanges: [],
        usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 1 },
        ...(out ?? {}),
      };
    } finally {
      this.concurrent--;
    }
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
