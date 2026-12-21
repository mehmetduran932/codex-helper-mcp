import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SERVER_VERSION, systemTools } from '../tools/system/index.js';
import { registerTools, type ToolContext, type ToolDef } from '../tools/define.js';
import { buildKindTools } from '../tools/kind-tools.js';
import { gitTools } from '../tools/git/index.js';
import { sessionTools } from '../tools/sessions/index.js';
import { taskTools } from '../tools/tasks/index.js';

export const INSTRUCTIONS = `Codex helper: delegate work to OpenAI Codex as an independent agent.
- Roles: advisor (codex_ask, codex_plan, codex_architecture, codex_debug, codex_second_opinion, ...), reviewer (codex_review, codex_review_diff, codex_security_audit, codex_review_loop, ...), developer (codex_implement, codex_fix, codex_refactor, codex_generate_tests, codex_run_tests, ...).
- Advisory/review tools are read-only. Development tools need a Git repo and write only inside the project.
- Long work: pass async=true, then poll codex_task_status / codex_task_wait; large outputs are paged via codex_task_result. Manage tasks with codex_task_list / _logs / _cancel / _retry; run many with codex_batch / codex_parallel (codex_task_dependencies for ordering).
- Isolate risky or parallel edits in a Git worktree: codex_worktree_create, then codex_worktree_diff / _review / _status, then codex_worktree_merge or _cleanup (codex_conflict_check before merging). codex_changed_files shows what a task touched.
- Keep context across calls with codex_session_create / _resume / _info / _history / _close.
- Server state: codex_health, codex_auth_status, codex_capabilities, codex_config_get; models per category via codex_model_settings_get / _set (codex_list_models for valid values).
- Prefer Codex for routine, well-specified work (small fixes, boilerplate, tests, docs) so Claude's own usage goes to decisions, orchestration and verification; do work yourself only when it needs private conversation context.
- Before delegating sizeable work call codex_usage (workSize small|medium|large) and follow its availability; if Codex is blocked or low on quota, do the work yourself, and if a task ends RATE_LIMITED or unfinished, keep its partial changes and finish the rest yourself.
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
