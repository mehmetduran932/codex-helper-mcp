import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { spawn } from 'node:child_process';
import { toErrorMessage } from '../../utils/errors.js';

export type RpcId = string | number;

export class RpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export type NotificationHandler = (method: string, params: unknown) => void;
/** Returns the result for a server-initiated request, or throws RpcError to reject it. */
export type ServerRequestHandler = (method: string, params: unknown) => Promise<unknown> | unknown;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  method: string;
  timer?: NodeJS.Timeout;
}

/**
 * Minimal JSON-RPC 2.0 client for `codex app-server` over stdio.
 * Wire format (verified against codex 0.179): one JSON object per line, `jsonrpc` field omitted.
 */
export class JsonRpcProcess {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<RpcId, Pending>();
  private buffer = '';
  private exited = false;
  private stderrTail = '';
  onNotification: NotificationHandler = () => undefined;
  onServerRequest: ServerRequestHandler = () => {
    throw new RpcError(-32601, 'Method not found');
  };
  onExit: (reason: string) => void = () => undefined;

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  get running(): boolean {
    return Boolean(this.child) && !this.exited;
  }

  start(): void {
    const child = spawn(this.command, this.args, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => {
      this.stderrTail = (this.stderrTail + c).slice(-4000);
    });
    child.stdin.on('error', () => undefined);
    child.on('error', (err) => this.handleExit(`spawn failed: ${err.message}`));
    child.on('close', (code, signal) =>
      this.handleExit(`app-server exited (code ${String(code)}, signal ${String(signal)})`),
    );
  }

  private handleExit(reason: string): void {
    if (this.exited) return;
    this.exited = true;
    const detail = this.stderrTail.trim() ? `${reason}: ${this.stderrTail.trim().slice(-500)}` : reason;
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(detail));
      this.pending.delete(id);
    }
    this.onExit(detail);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // non-protocol output on stdout is ignored
    }
    const id = msg['id'] as RpcId | undefined;
    const method = msg['method'] as string | undefined;
    if (method !== undefined && id !== undefined) {
      void this.answerServerRequest(id, method, msg['params']);
    } else if (method !== undefined) {
      try {
        this.onNotification(method, msg['params']);
      } catch {
        /* a failing handler must not kill the reader */
      }
    } else if (id !== undefined) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      const err = msg['error'] as { code?: number; message?: string; data?: unknown } | undefined;
      if (err) p.reject(new RpcError(err.code ?? -32000, err.message ?? `${p.method} failed`, err.data));
      else p.resolve(msg['result']);
    }
  }

  private async answerServerRequest(id: RpcId, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.onServerRequest(method, params);
      this.write({ id, result: result ?? null });
    } catch (err) {
      const e = err instanceof RpcError ? err : new RpcError(-32603, toErrorMessage(err));
      this.write({ id, error: { code: e.code, message: e.message } });
    }
  }

  private write(obj: unknown): void {
    if (!this.child || this.exited) return;
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (!this.child || this.exited) return Promise.reject(new Error('app-server is not running'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`${method} timed out after ${timeoutMs} ms`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method, timer });
      this.write({ id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  /** Signals the whole process group on POSIX, because the npm launcher spawns the native binary as a child. */
  private signal(sig: NodeJS.Signals): void {
    const child = this.child;
    if (!child?.pid) return;
    try {
      if (process.platform === 'win32') child.kill(sig);
      else process.kill(-child.pid, sig);
    } catch {
      /* already gone */
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child || this.exited) return;
    const gone = new Promise<void>((resolve) => child.once('close', () => resolve()));
    child.stdin.end();
    this.signal('SIGTERM');
    const timer = setTimeout(() => this.signal('SIGKILL'), 2000);
    await Promise.race([gone, new Promise<void>((r) => setTimeout(r, 5000).unref())]);
    clearTimeout(timer);
    child.stdout.destroy();
    child.stderr.destroy();
    this.handleExit('stopped');
  }
}
