// Scripted JSON-RPC peer that speaks the app-server wire format (newline-delimited JSON, no "jsonrpc" field).
// It is a protocol fixture for testing the client side, not a provider: the provider under test is real.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_AS_MODE ?? 'ok';
const log = (line) => process.env.FAKE_AS_LOG && appendFileSync(process.env.FAKE_AS_LOG, `${line}\n`);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const rl = createInterface({ input: process.stdin });
let threadSeq = 0;
let turnSeq = 0;
const pendingApprovals = new Map();
let interrupted = false;
let current;

const item = (it) => ({
  method: 'item/completed',
  params: { threadId: current.threadId, turnId: current.turnId, item: it },
});

function runTurn(threadId, params) {
  const turnId = `turn-${++turnSeq}`;
  current = { threadId, turnId };
  interrupted = false;
  out({
    method: 'turn/started',
    params: { threadId, turn: { id: turnId, items: [], status: 'inProgress' } },
  });
  const finish = (status, error) =>
    out({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, items: [], status, ...(error ? { error } : {}) } },
    });
  const usage = {
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId,
      tokenUsage: {
        last: {
          inputTokens: 1,
          cachedInputTokens: 0,
          outputTokens: 1,
          reasoningOutputTokens: 0,
          totalTokens: 2,
        },
        total: {
          inputTokens: 10,
          cachedInputTokens: 4,
          outputTokens: 5,
          reasoningOutputTokens: 2,
          totalTokens: 15,
        },
      },
    },
  };
  setTimeout(() => {
    if (mode === 'hang' || mode === 'crash-hang') return; // wait for interrupt
    if (mode === 'rate-limit') {
      out({
        method: 'error',
        params: {
          threadId,
          turnId,
          willRetry: false,
          error: { message: 'You hit your usage limit. Try again at 5pm.' },
        },
      });
      return finish('failed', { message: 'usage limit' });
    }
    if (mode === 'approval') {
      out({
        id: 900,
        method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId, itemId: 'c1', command: 'rm -rf /' },
      });
      pendingApprovals.set(900, () => {
        out(item({ type: 'agentMessage', id: 'm1', text: 'approval was declined' }));
        finish('completed');
      });
      return;
    }
    out(item({ type: 'reasoning', id: 'r1', summary: ['thinking'], content: [] }));
    out(
      item({
        type: 'commandExecution',
        id: 'c1',
        command: 'npm test',
        commandActions: [],
        cwd: '/x',
        status: 'completed',
        exitCode: 0,
        aggregatedOutput: 'ok',
      }),
    );
    out(
      item({
        type: 'fileChange',
        id: 'f1',
        status: 'completed',
        changes: [{ path: 'src/a.ts', kind: { type: 'update', move_path: null }, diff: '' }],
      }),
    );
    out(usage);
    out(item({ type: 'agentMessage', id: 'm1', text: `echo:${params.input[0].text}` }));
    finish('completed');
  }, 20);
  return { turn: { id: turnId, items: [], status: 'inProgress' } };
}

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === undefined && msg.id !== undefined) {
    // response to a server request we sent
    pendingApprovals.get(msg.id)?.(msg.result);
    if (msg.result) log(`approval-result:${JSON.stringify(msg.result)}`);
    return;
  }
  if (msg.id === undefined) return; // notification (initialized)
  const reply = (result) => out({ id: msg.id, result });
  const fail = (message, code = -32000) => out({ id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize':
      return reply({ userAgent: 'fake/0', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'linux' });
    case 'thread/start': {
      log(`thread/start:${JSON.stringify(msg.params)}`);
      if (mode === 'start-fails') return fail('Not logged in');
      return reply({ thread: { id: `thread-${++threadSeq}` }, model: 'm', cwd: msg.params.cwd });
    }
    case 'thread/resume':
      log(`thread/resume:${JSON.stringify(msg.params)}`);
      return reply({ thread: { id: msg.params.threadId }, model: 'm', cwd: msg.params.cwd });
    case 'turn/start':
      log(`turn/start:${JSON.stringify(msg.params)}`);
      return reply(runTurn(msg.params.threadId, msg.params));
    case 'turn/interrupt':
      interrupted = true;
      reply({});
      return out({
        method: 'turn/completed',
        params: {
          threadId: msg.params.threadId,
          turn: { id: msg.params.turnId, items: [], status: 'interrupted' },
        },
      });
    case 'model/list':
      return reply({ data: [{ id: 'gpt-x', model: 'gpt-x', displayName: 'GPT X' }], nextCursor: null });
    case 'account/rateLimits/read':
      return reply({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1 } } });
    case 'account/usage/read':
      return fail('codex account authentication required to read token usage');
    default:
      return fail(`unknown method ${msg.method}`, -32601);
  }
});
if (mode.startsWith('crash')) setTimeout(() => process.exit(3), 300);
void interrupted;
