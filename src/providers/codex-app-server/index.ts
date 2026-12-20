import type { Config } from '../../config/index.js';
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
import { JsonRpcProcess, RpcError } from './jsonrpc.js';

/* Shapes below are the subset of the generated app-server v2 protocol this provider reads
   (codex app-server generate-json-schema, codex 0.179). */
interface TurnPayload {
  id: string;
  status: 'completed' | 'interrupted' | 'failed' | 'inProgress';
  error?: { message: string } | null;
}
interface ItemPayload {
  type: string;
  id: string;
  text?: string;
  command?: string;
  status?: string;
  exitCode?: number | null;
  aggregatedOutput?: string | null;
  summary?: string[];
  content?: string[];
  changes?: Array<{ path: string; kind: { type: string } | string }>;
}
interface TokenBreakdown {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

const CLIENT_INFO = { name: 'codex-helper-mcp', title: 'Codex Helper MCP', version: '0.1.0' };

export interface ModelEntry {
  id?: string;
  model?: string;
  displayName?: string;
  [k: string]: unknown;
}

/**
 * EXPERIMENTAL provider speaking JSON-RPC to `codex app-server`. Opt-in via CODEX_HELPER_ENABLE_APP_SERVER.
 * Approvals are never granted automatically: every approval request is declined, because this server runs
 * headless and no human sees the prompt. Use approval "never" together with a sandbox instead.
 */
export class CodexAppServerProvider implements AgentProvider {
  readonly id = 'codex-app-server' as const;
  readonly experimental = true;
  private rpc?: JsonRpcProcess;
  private starting?: Promise<JsonRpcProcess>;
  private readonly listeners = new Map<string, (method: string, params: Record<string, unknown>) => void>();
  private readonly declined: string[] = [];

  constructor(
    private readonly bin: CodexBinary,
    private readonly config: Pick<Config, 'defaultTimeoutMs'>,
  ) {}

  capabilities(): ProviderCapabilities {
    return {
      id: this.id,
      experimental: true,
      streaming: true,
      resume: true,
      outputSchema: true,
      approvalPolicies: ['never', 'on-request', 'untrusted'],
      networkControl: true,
      additionalDirs: false,
      cancellation: true,
    };
  }

  async probe(): Promise<ProviderProbe> {
    try {
      const version = await codexVersion(this.bin);
      return { available: true, version, binary: this.bin.command };
    } catch (err) {
      return { available: false, reason: toErrorMessage(err) };
    }
  }

  validate(req: Parameters<AgentProvider['validate']>[0]): void {
    if (req.additionalDirs?.length)
      throw new HelperError(
        'UNSUPPORTED_PARAMETER',
        'codex-app-server does not support additionalDirs in this server; use codex-sdk or codex-cli.',
      );
    if (req.approval === ('on-failure' as string))
      throw new HelperError('UNSUPPORTED_PARAMETER', 'approval "on-failure" is not accepted by app-server.');
  }

  private async connection(): Promise<JsonRpcProcess> {
    if (this.rpc?.running) return this.rpc;
    this.starting ??= this.boot().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async boot(): Promise<JsonRpcProcess> {
    const rpc = new JsonRpcProcess(this.bin.command, [...this.bin.prefixArgs, 'app-server']);
    rpc.onNotification = (method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      const threadId = typeof p['threadId'] === 'string' ? p['threadId'] : undefined;
      if (threadId) this.listeners.get(threadId)?.(method, p);
      else for (const l of this.listeners.values()) l(method, p);
    };
    rpc.onServerRequest = (method, params) => this.answerServerRequest(method, params);
    rpc.onExit = (reason) => {
      for (const l of this.listeners.values()) l('__exit__', { reason });
      if (this.rpc === rpc) this.rpc = undefined;
    };
    try {
      rpc.start();
      await rpc.request('initialize', { clientInfo: CLIENT_INFO }, 20_000);
      rpc.notify('initialized');
    } catch (err) {
      await rpc.stop().catch(() => undefined);
      throw new ProviderError(
        'PROVIDER_UNAVAILABLE',
        `Could not start codex app-server: ${toErrorMessage(err)}`,
        {
          started: false,
        },
      );
    }
    this.rpc = rpc;
    return rpc;
  }

  /** Headless: nothing may be approved implicitly. Unknown requests are rejected. */
  private answerServerRequest(method: string, params: unknown): unknown {
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval': {
        const p = (params ?? {}) as { command?: string };
        this.declined.push(`${method}${p.command ? `: ${p.command}` : ''}`);
        return { decision: 'decline' };
      }
      case 'applyPatchApproval':
      case 'execCommandApproval':
        this.declined.push(method);
        return { decision: 'denied' };
      default:
        throw new RpcError(-32601, `Server request ${method} is not supported by this headless client`);
    }
  }

  async run(req: ProviderRunRequest): Promise<ProviderRunResult> {
    const rpc = await this.connection();
    let started = false;
    let threadId = req.threadId;
    let turnId: string | undefined;
    let finalResponse = '';
    let usage: ProviderUsage | undefined;
    let failure: string | undefined;
    const state: { turnStatus: TurnPayload['status'] } = { turnStatus: 'inProgress' };
    const commands: ProviderRunResult['commands'] = [];
    const reportedChanges: ProviderRunResult['reportedChanges'] = [];
    const declinedBefore = this.declined.length;
    let finish: () => void = () => undefined;
    const completed = new Promise<void>((resolve) => (finish = resolve));

    const emit = (e: ProviderEvent): void => req.onEvent(e);
    const handler = (method: string, p: Record<string, unknown>): void => {
      switch (method) {
        case 'turn/started':
          started = true;
          turnId = (p['turn'] as TurnPayload).id;
          emit({ type: 'turn.started' });
          break;
        case 'item/completed': {
          started = true;
          const it = p['item'] as ItemPayload;
          this.onItem(it, emit, commands, reportedChanges, (t) => (finalResponse = t));
          break;
        }
        case 'thread/tokenUsage/updated': {
          const last = (p['tokenUsage'] as { total: TokenBreakdown }).total;
          usage = {
            input_tokens: last.inputTokens,
            cached_input_tokens: last.cachedInputTokens,
            output_tokens: last.outputTokens,
            reasoning_output_tokens: last.reasoningOutputTokens,
          };
          break;
        }
        case 'error': {
          const err = p['error'] as { message: string };
          if (p['willRetry'] === true) emit({ type: 'warning', message: `retrying: ${err.message}` });
          else failure = err.message;
          break;
        }
        case 'warning':
          emit({ type: 'warning', message: String(p['message'] ?? 'warning') });
          break;
        case 'turn/completed': {
          const turn = p['turn'] as TurnPayload;
          state.turnStatus = turn.status;
          if (turn.status === 'failed') failure ??= turn.error?.message ?? 'turn failed';
          finish();
          break;
        }
        case '__exit__':
          failure ??= String(p['reason']);
          state.turnStatus = 'failed';
          finish();
          break;
        default:
          break;
      }
    };

    const onAbort = (): void => {
      if (threadId && turnId)
        void rpc.request('turn/interrupt', { threadId, turnId }, 10_000).catch(() => undefined);
    };

    try {
      const common = {
        cwd: req.cwd,
        approvalPolicy: req.approval,
        sandbox: req.sandbox,
        ...(req.model ? { model: req.model } : {}),
      };
      const opened = req.threadId
        ? await rpc.request<{ thread: { id: string } }>('thread/resume', {
            threadId: req.threadId,
            ...common,
          })
        : await rpc.request<{ thread: { id: string } }>('thread/start', common);
      threadId = opened.thread.id;
      emit({ type: 'thread.started', threadId });
      this.listeners.set(threadId, handler);
      if (req.signal.aborted)
        throw new ProviderError('CANCELLED', 'Run aborted', { started: false, threadId });
      req.signal.addEventListener('abort', onAbort, { once: true });

      const sandboxPolicy =
        req.sandbox === 'read-only'
          ? { type: 'readOnly', networkAccess: req.networkAccess }
          : req.sandbox === 'workspace-write'
            ? { type: 'workspaceWrite', networkAccess: req.networkAccess, writableRoots: [req.cwd] }
            : { type: 'dangerFullAccess' };
      const turn = await rpc.request<{ turn: TurnPayload }>('turn/start', {
        threadId,
        input: [{ type: 'text', text: req.prompt }],
        sandboxPolicy,
        approvalPolicy: req.approval,
        ...(req.model ? { model: req.model } : {}),
        ...(req.reasoningEffort ? { effort: req.reasoningEffort } : {}),
        ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
      });
      started = true;
      turnId ??= turn.turn.id;
      if (req.signal.aborted) onAbort();
      await completed;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (req.signal.aborted) throw new ProviderError('CANCELLED', 'Run aborted', { started, threadId });
      const msg = toErrorMessage(err);
      const c = classifyFailure(msg);
      throw new ProviderError(c.code, msg, { started, retryable: c.retryable, threadId });
    } finally {
      req.signal.removeEventListener('abort', onAbort);
      if (threadId) this.listeners.delete(threadId);
    }

    if (state.turnStatus === 'interrupted' || req.signal.aborted)
      throw new ProviderError('CANCELLED', 'Run interrupted', { started: true, threadId });
    if (failure) {
      const c = classifyFailure(failure);
      throw new ProviderError(c.code, failure, { started: true, retryable: c.retryable, threadId });
    }
    for (const d of this.declined.slice(declinedBefore))
      emit({ type: 'warning', message: `approval request declined (headless): ${d}` });
    return { threadId, finalResponse, usage, commands, reportedChanges };
  }

  private onItem(
    it: ItemPayload,
    emit: (e: ProviderEvent) => void,
    commands: ProviderRunResult['commands'],
    changes: ProviderRunResult['reportedChanges'],
    setFinal: (t: string) => void,
  ): void {
    if (it.type === 'agentMessage' && it.text !== undefined) {
      setFinal(it.text);
      emit({ type: 'message', text: it.text });
    } else if (it.type === 'reasoning') {
      const text = [...(it.summary ?? []), ...(it.content ?? [])].join('\n');
      if (text) emit({ type: 'reasoning', text });
    } else if (it.type === 'commandExecution') {
      const exitCode = it.exitCode ?? undefined;
      commands.push({ command: it.command ?? '', exitCode, status: it.status ?? 'completed' });
      emit({
        type: 'command',
        command: it.command ?? '',
        status: it.status ?? 'completed',
        exitCode,
        output: (it.aggregatedOutput ?? '').slice(-2000),
      });
    } else if (it.type === 'fileChange') {
      const list = (it.changes ?? []).map((c) => ({
        path: c.path,
        kind: typeof c.kind === 'string' ? c.kind : c.kind.type,
      }));
      if (it.status === 'completed') changes.push(...list);
      emit({ type: 'file_change', changes: list, status: it.status ?? 'completed' });
    }
  }

  /** Raw account queries used by capability discovery and official usage. */
  async query<T = unknown>(method: string, params?: unknown): Promise<T> {
    const rpc = await this.connection();
    return rpc.request<T>(method, params, 20_000);
  }

  async listModels(): Promise<ModelEntry[]> {
    const out: ModelEntry[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page: { data: ModelEntry[]; nextCursor?: string | null } = await this.query('model/list', {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      out.push(...page.data);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return out;
  }

  async dispose(): Promise<void> {
    this.listeners.clear();
    await this.rpc?.stop();
    this.rpc = undefined;
  }
}
