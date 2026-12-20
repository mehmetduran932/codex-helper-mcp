import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SERVER_VERSION, systemTools } from '../tools/system/index.js';
import { registerTools, type ToolContext, type ToolDef } from '../tools/define.js';
import { buildKindTools } from '../tools/kind-tools.js';
import { gitTools } from '../tools/git/index.js';
import { sessionTools } from '../tools/sessions/index.js';
import { taskTools } from '../tools/tasks/index.js';

const INSTRUCTIONS = `Codex helper: delegate work to OpenAI Codex as an independent agent.
- Advisory/review tools are read-only. Development tools need a Git repo and write only inside the project.
- Long work: pass async=true, then poll codex_task_status / codex_task_wait; large outputs are paged via codex_task_result.
- Always verify Codex results (changedFiles, testResults, findings) before accepting them.
- Nothing is committed, merged or pushed automatically.`;

export function allTools(): ToolDef[] {
  return [...systemTools(), ...buildKindTools(), ...taskTools(), ...sessionTools(), ...gitTools()];
}

export function createMcpServer(ctx: ToolContext, extra: ToolDef[] = []): McpServer {
  const server = new McpServer(
    { name: 'codex-helper-mcp', version: SERVER_VERSION },
    { instructions: INSTRUCTIONS },
  );
  registerTools(server, ctx, [...allTools(), ...extra]);
  return server;
}
