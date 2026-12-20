import type { ThreadEvent, ThreadItem, ThreadOptions } from '@openai/codex-sdk';
import { Codex } from '@openai/codex-sdk';
import { HelperError, toErrorMessage } from '../../utils/errors.js';
import type { CodexBinary } from '../codex-binary.js';
import { codexVersion } from '../codex-binary.js';
import type {
  AgentProvider,
  ProviderCapabilities,
  ProviderEvent,
  ProviderProbe,
  ProviderRunRequest,
  ProviderRunResult,
  ProviderUsage,
} from '../types.js';
import { classifyFailure, ProviderError } from '../types.js';

/** Primary provider: official `@openai/codex-sdk`, which drives the Codex CLI and its own login session. */
export class CodexSDKProvider implements AgentProvider {
  readonly id = 'codex-sdk' as const;
  readonly experimental = false;
  private readonly codex: Codex;

  constructor(private readonly bin: CodexBinary) {
    this.codex = new Codex(bin.sdkPath ? { codexPathOverride: bin.sdkPath } : {});
  }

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
    try {
      return {
        available: true,
        version: await codexVersion(this.bin),
        binary: this.bin.sdkPath ?? '(bundled with @openai/codex-sdk)',
      };
    } catch (err) {
      return { available: false, reason: toErrorMessage(err) };
    }
  }

  validate(): void {
    /* every parameter in ProviderRunRequest maps to a ThreadOptions/TurnOptions field */
  }

  async run(req: ProviderRunRequest): Promise<ProviderRunResult> {
    const options: ThreadOptions = {
      workingDirectory: req.cwd,
      sandboxMode: req.sandbox,
      approvalPolicy: req.approval,
      networkAccessEnabled: req.networkAccess,
      webSearchMode: 'disabled',
      skipGitRepoCheck: req.sandbox === 'read-only',
      ...(req.model ? { model: req.model } : {}),
      ...(req.reasoningEffort
        ? { modelReasoningEffort: req.reasoningEffort as ThreadOptions['modelReasoningEffort'] }
        : {}),
      ...(req.additionalDirs?.length ? { additionalDirectories: req.additionalDirs } : {}),
    };
    const thread = req.threadId
      ? this.codex.resumeThread(req.threadId, options)
      : this.codex.startThread(options);

    let started = false;
    let threadId = req.threadId;
    let finalResponse = '';
    let usage: ProviderUsage | undefined;
    const commands: ProviderRunResult['commands'] = [];
    const reportedChanges: ProviderRunResult['reportedChanges'] = [];
    let failure: string | undefined;

    try {
      const { events } = await thread.runStreamed(req.prompt, {
        signal: req.signal,
        ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
      });
      for await (const ev of events) {
        started = true;
        const mapped = mapEvent(ev);
        for (const m of mapped) req.onEvent(m);
        if (ev.type === 'thread.started') threadId = ev.thread_id;
        if (ev.type === 'turn.completed') usage = pickUsage(ev.usage);
        if (ev.type === 'turn.failed') failure = ev.error.message;
        if (ev.type === 'error') failure = ev.message;
        if (ev.type === 'item.completed') {
          collect(ev.item, commands, reportedChanges);
          if (ev.item.type === 'agent_message') finalResponse = ev.item.text;
        }
      }
    } catch (err) {
      if (req.signal.aborted)
        throw new ProviderError('CANCELLED', 'Run aborted', { started, threadId: thread.id ?? threadId });
      const msg = toErrorMessage(err);
      const c = classifyFailure(msg);
      throw new ProviderError(c.code, msg, {
        started,
        retryable: c.retryable,
        threadId: thread.id ?? threadId,
      });
    }
    if (failure) {
      const c = classifyFailure(failure);
      throw new ProviderError(c.code, failure, {
        started: true,
        retryable: c.retryable,
        threadId: thread.id ?? threadId,
      });
    }
    if (req.signal.aborted)
      throw new ProviderError('CANCELLED', 'Run aborted', { started, threadId: thread.id ?? threadId });
    return { threadId: thread.id ?? threadId, finalResponse, usage, commands, reportedChanges };
  }
}

function pickUsage(u: {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}): ProviderUsage {
  return {
    input_tokens: u.input_tokens,
    cached_input_tokens: u.cached_input_tokens,
    output_tokens: u.output_tokens,
    reasoning_output_tokens: u.reasoning_output_tokens,
  };
}

function collect(
  item: ThreadItem,
  commands: ProviderRunResult['commands'],
  changes: ProviderRunResult['reportedChanges'],
): void {
  if (item.type === 'command_execution')
    commands.push({ command: item.command, exitCode: item.exit_code, status: item.status });
  if (item.type === 'file_change' && item.status === 'completed')
    for (const c of item.changes) changes.push({ path: c.path, kind: c.kind });
}

export function mapEvent(ev: ThreadEvent): ProviderEvent[] {
  switch (ev.type) {
    case 'thread.started':
      return [{ type: 'thread.started', threadId: ev.thread_id }];
    case 'turn.started':
      return [{ type: 'turn.started' }];
    case 'turn.completed':
      return [{ type: 'usage', usage: pickUsage(ev.usage) }];
    case 'turn.failed':
      return [{ type: 'error', message: ev.error.message }];
    case 'error':
      return [{ type: 'error', message: ev.message }];
    case 'item.completed': {
      const it = ev.item;
      if (it.type === 'agent_message') return [{ type: 'message', text: it.text }];
      if (it.type === 'reasoning') return [{ type: 'reasoning', text: it.text }];
      if (it.type === 'command_execution')
        return [
          {
            type: 'command',
            command: it.command,
            status: it.status,
            exitCode: it.exit_code,
            output: it.aggregated_output.slice(-2000),
          },
        ];
      if (it.type === 'file_change') return [{ type: 'file_change', changes: it.changes, status: it.status }];
      if (it.type === 'error') return [{ type: 'warning', message: it.message }];
      return [];
    }
    default:
      return [];
  }
}

export function assertSupported(cond: boolean, message: string): void {
  if (!cond) throw new HelperError('UNSUPPORTED_PARAMETER', message);
}
