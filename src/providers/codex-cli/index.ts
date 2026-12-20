import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadEvent } from '@openai/codex-sdk';
import { HelperError, toErrorMessage } from '../../utils/errors.js';
import type { CodexBinary } from '../codex-binary.js';
import { codexVersion } from '../codex-binary.js';
import { mapEvent } from '../codex-sdk/index.js';
import type {
  AgentProvider,
  ProviderCapabilities,
  ProviderProbe,
  ProviderRunRequest,
  ProviderRunResult,
  ProviderUsage,
} from '../types.js';
import { classifyFailure, ProviderError } from '../types.js';

const STDERR_CAP = 64 * 1024;
const KILL_GRACE_MS = 5000;

/** Builds the argument vector for `codex exec`. Pure, so it can be unit-tested without a Codex install. */
export function buildExecArgs(req: ProviderRunRequest, schemaFile?: string): string[] {
  const tomlString = (s: string): string => JSON.stringify(s);
  const args: string[] = ['exec'];
  if (req.threadId) args.push('resume');
  args.push('--json');
  if (req.sandbox === 'read-only') args.push('--skip-git-repo-check');
  if (req.model) args.push('-m', req.model);
  if (req.reasoningEffort) args.push('-c', `model_reasoning_effort=${tomlString(req.reasoningEffort)}`);
  if (schemaFile) args.push('--output-schema', schemaFile);
  if (req.threadId) {
    // `codex exec resume` has no --sandbox/--cd flags: the sandbox is set through config and cwd through the process.
    args.push('-c', `sandbox_mode=${tomlString(req.sandbox)}`);
  } else {
    args.push('-C', req.cwd, '-s', req.sandbox);
    for (const d of req.additionalDirs ?? []) args.push('--add-dir', d);
  }
  if (req.networkAccess && req.sandbox === 'workspace-write')
    args.push('-c', 'sandbox_workspace_write.network_access=true');
  if (req.threadId) args.push(req.threadId);
  args.push('-'); // prompt is read from stdin: no argument-length limits, no leading-dash ambiguity
  return args;
}

/** Alternative provider: official `codex exec --json`. Arguments are passed as a vector, never through a shell. */
export class CodexCLIProvider implements AgentProvider {
  readonly id = 'codex-cli' as const;
  readonly experimental = false;

  constructor(private readonly bin: CodexBinary) {}

  capabilities(): ProviderCapabilities {
    return {
      id: this.id,
      experimental: false,
      streaming: true,
      resume: true,
      outputSchema: true,
      approvalPolicies: ['never'],
      networkControl: true,
      additionalDirs: true,
      cancellation: true,
    };
  }

  async probe(): Promise<ProviderProbe> {
    try {
      return { available: true, version: await codexVersion(this.bin), binary: this.bin.command };
    } catch (err) {
      return { available: false, reason: toErrorMessage(err) };
    }
  }

  validate(req: Pick<ProviderRunRequest, 'approval' | 'additionalDirs' | 'threadId'>): void {
    if (req.approval !== 'never') {
      throw new HelperError(
        'UNSUPPORTED_PARAMETER',
        `codex-cli runs non-interactively and only supports approvalPolicy "never" (got "${req.approval}"). Use codex-sdk or codex-app-server.`,
      );
    }
    if (req.threadId && req.additionalDirs?.length) {
      throw new HelperError(
        'UNSUPPORTED_PARAMETER',
        'codex-cli cannot add writable directories when resuming a session.',
      );
    }
  }

  async run(req: ProviderRunRequest): Promise<ProviderRunResult> {
    this.validate(req);
    let schemaDir: string | undefined;
    let schemaFile: string | undefined;
    if (req.outputSchema) {
      schemaDir = mkdtempSync(join(tmpdir(), 'codex-helper-schema-'));
      schemaFile = join(schemaDir, 'schema.json');
      writeFileSync(schemaFile, JSON.stringify(req.outputSchema));
    }
    try {
      return await this.spawnRun(req, buildExecArgs(req, schemaFile));
    } finally {
      if (schemaDir) rmSync(schemaDir, { recursive: true, force: true });
    }
  }

  private spawnRun(req: ProviderRunRequest, args: string[]): Promise<ProviderRunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin.command, [...this.bin.prefixArgs, ...args], {
        cwd: req.cwd,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let started = false;
      let threadId = req.threadId;
      let finalResponse = '';
      let usage: ProviderUsage | undefined;
      let failure: string | undefined;
      let stderr = '';
      let buf = '';
      let killTimer: NodeJS.Timeout | undefined;
      const commands: ProviderRunResult['commands'] = [];
      const reportedChanges: ProviderRunResult['reportedChanges'] = [];

      const onAbort = (): void => {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      };
      if (req.signal.aborted) onAbort();
      else req.signal.addEventListener('abort', onAbort, { once: true });

      const handleLine = (line: string): void => {
        if (!line.trim()) return;
        let ev: ThreadEvent;
        try {
          ev = JSON.parse(line) as ThreadEvent;
        } catch {
          req.onEvent({ type: 'warning', message: `Unparseable stdout line: ${line.slice(0, 200)}` });
          return;
        }
        started = true;
        for (const m of mapEvent(ev)) req.onEvent(m);
        if (ev.type === 'thread.started') threadId = ev.thread_id;
        if (ev.type === 'turn.completed') usage = { ...ev.usage };
        if (ev.type === 'turn.failed') failure = ev.error.message;
        if (ev.type === 'error') failure = ev.message;
        if (ev.type === 'item.completed') {
          const it = ev.item;
          if (it.type === 'agent_message') finalResponse = it.text;
          if (it.type === 'command_execution')
            commands.push({ command: it.command, exitCode: it.exit_code, status: it.status });
          if (it.type === 'file_change' && it.status === 'completed')
            for (const c of it.changes) reportedChanges.push({ path: c.path, kind: c.kind });
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          handleLine(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_CAP);
      });
      child.on('error', (err) => {
        if (killTimer) clearTimeout(killTimer);
        reject(
          new ProviderError('PROVIDER_UNAVAILABLE', `Cannot spawn codex: ${err.message}`, { started: false }),
        );
      });
      child.on('close', (code) => {
        if (killTimer) clearTimeout(killTimer);
        req.signal.removeEventListener('abort', onAbort);
        if (buf.trim()) handleLine(buf);
        if (req.signal.aborted)
          return reject(new ProviderError('CANCELLED', 'Run aborted', { started, threadId }));
        const problem =
          failure ??
          (code !== 0 ? stderr.trim().slice(-2000) || `codex exited with code ${code}` : undefined);
        if (problem) {
          const c = classifyFailure(problem);
          return reject(
            new ProviderError(c.code, problem, {
              started: started || code !== 0,
              retryable: c.retryable,
              threadId,
            }),
          );
        }
        resolve({ threadId, finalResponse, usage, commands, reportedChanges });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(req.prompt);
    });
  }
}
