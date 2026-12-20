import { z } from 'zod';
import type { SessionRow } from '../../database/types.js';
import { providerSchema } from '../../schemas/common.js';
import { resolveProjectPath } from '../../security/paths.js';
import { HelperError } from '../../utils/errors.js';
import { defineTool, emptyResponse, type ToolContext, type ToolDef } from '../define.js';

const view = (s: SessionRow, ctx: ToolContext): Record<string, unknown> => ({
  sessionId: s.id,
  project: ctx.store.getProject(s.project_id)?.path,
  provider: s.provider,
  codexThreadId: s.thread_id,
  title: s.title,
  status: s.status,
  model: s.model,
  reasoningEffort: s.reasoning_effort,
  turns: s.turn_count,
  createdAt: s.created_at,
  updatedAt: s.updated_at,
});

function mustGet(ctx: ToolContext, id: string): SessionRow {
  const s = ctx.store.getSession(id);
  if (!s) throw new HelperError('NOT_FOUND', `Unknown sessionId: ${id}`);
  return s;
}

export function sessionTools(): ToolDef[] {
  return [
    defineTool({
      name: 'codex_session_create',
      title: 'Create session',
      description:
        'Create a persistent Codex session for a project. Later calls pass sessionId so Codex keeps its context and nothing has to be re-sent. Sessions are also created automatically by every task.',
      input: {
        projectPath: z.string().min(1),
        title: z.string().max(200).optional(),
        model: z.string().optional(),
        reasoningEffort: z.string().optional(),
        provider: providerSchema.optional(),
      },
      readOnly: false,
      handler: (a, ctx) => {
        const path = resolveProjectPath(a.projectPath, ctx.config);
        const project = ctx.store.upsertProject(path);
        const provider = ctx.providers.select(a.provider);
        const s = ctx.store.createSession({
          project_id: project.id,
          provider: provider.id,
          thread_id: null,
          title: a.title ?? null,
          model: a.model ?? null,
          reasoning_effort: a.reasoningEffort ?? null,
          sandbox_mode: null,
        });
        return emptyResponse('Session created', { sessionId: s.id, data: view(s, ctx) });
      },
    }),
    defineTool({
      name: 'codex_session_list',
      title: 'List sessions',
      description: 'List persisted Codex sessions, optionally for one project. Survives MCP restarts.',
      input: {
        projectPath: z.string().optional(),
        status: z.enum(['active', 'closed']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      readOnly: true,
      handler: (a, ctx) => {
        const projectId = a.projectPath
          ? ctx.store.upsertProject(resolveProjectPath(a.projectPath, ctx.config)).id
          : undefined;
        const rows = ctx.store.listSessions({ projectId, status: a.status }).slice(0, a.limit ?? 50);
        return emptyResponse(`${rows.length} session(s)`, {
          data: { sessions: rows.map((s) => view(s, ctx)) },
        });
      },
    }),
    defineTool({
      name: 'codex_session_resume',
      title: 'Resume session',
      description:
        'Re-open a closed session, or adopt an existing local Codex thread (threadId from `codex resume` / ~/.codex/sessions) as a session so Codex continues with its old context. Optionally send a follow-up prompt (read-only ask).',
      input: {
        sessionId: z.string().optional(),
        threadId: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('Existing Codex thread id to adopt (needs projectPath).'),
        projectPath: z.string().optional(),
        prompt: z
          .string()
          .max(30_000)
          .optional()
          .describe('Follow-up question to send right away (read-only).'),
        async: z.boolean().optional(),
      },
      readOnly: false,
      handler: async (a, ctx) => {
        let s: SessionRow;
        if (a.sessionId) {
          s = mustGet(ctx, a.sessionId);
          if (s.status === 'closed') ctx.store.updateSession(s.id, { status: 'active' });
        } else if (a.threadId && a.projectPath) {
          const path = resolveProjectPath(a.projectPath, ctx.config);
          const project = ctx.store.upsertProject(path);
          const existing = ctx.store.getSessionByThread(a.threadId);
          if (existing && existing.project_id !== project.id)
            throw new HelperError('CONFLICT', 'That Codex thread is already bound to another project.');
          s =
            existing ??
            ctx.store.createSession({
              project_id: project.id,
              provider: ctx.providers.select().id,
              thread_id: a.threadId,
              title: 'Adopted Codex thread',
              model: null,
              reasoning_effort: null,
              sandbox_mode: null,
            });
          if (s.status === 'closed') ctx.store.updateSession(s.id, { status: 'active' });
        } else
          throw new HelperError('INVALID_INPUT', 'Provide sessionId, or threadId together with projectPath.');
        s = mustGet(ctx, s.id);
        if (!a.prompt) return emptyResponse('Session ready', { sessionId: s.id, data: view(s, ctx) });
        const project = ctx.store.getProject(s.project_id);
        return ctx.tasks.submit({
          kind: 'ask',
          userPrompt: a.prompt,
          params: { projectPath: project?.path ?? '', sessionId: s.id, async: a.async },
        });
      },
    }),
    defineTool({
      name: 'codex_session_info',
      title: 'Session info',
      description: 'Details of one session including its most recent tasks.',
      input: { sessionId: z.string() },
      readOnly: true,
      handler: (a, ctx) => {
        const s = mustGet(ctx, a.sessionId);
        const { rows } = ctx.store.listTasks({ sessionId: s.id }, 10);
        return emptyResponse('Session', {
          sessionId: s.id,
          data: {
            ...view(s, ctx),
            recentTasks: rows.map((t) => ({
              taskId: t.id,
              kind: t.kind,
              status: t.status,
              summary: t.summary,
              createdAt: t.created_at,
            })),
          },
        });
      },
    }),
    defineTool({
      name: 'codex_session_close',
      title: 'Close session',
      description:
        'Mark a session closed in the helper. The underlying Codex thread files are left untouched.',
      input: { sessionId: z.string() },
      readOnly: false,
      idempotent: true,
      handler: (a, ctx) => {
        const s = mustGet(ctx, a.sessionId);
        const busy = ctx.store.listTasks(
          { sessionId: s.id, status: ['queued', 'running', 'blocked'] },
          1,
        ).total;
        if (busy > 0)
          throw new HelperError('CONFLICT', 'Session has queued or running tasks; cancel them first.');
        ctx.store.updateSession(s.id, { status: 'closed' });
        return emptyResponse('Session closed', { sessionId: s.id });
      },
    }),
    defineTool({
      name: 'codex_session_history',
      title: 'Session history',
      description:
        'Tasks run in a session, newest first, with summaries (not full outputs; use codex_task_result for those).',
      input: {
        sessionId: z.string(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      readOnly: true,
      handler: (a, ctx) => {
        mustGet(ctx, a.sessionId);
        const { rows, total } = ctx.store.listTasks({ sessionId: a.sessionId }, a.limit ?? 20, a.offset ?? 0);
        return emptyResponse(`${rows.length} of ${total} task(s)`, {
          sessionId: a.sessionId,
          data: {
            total,
            tasks: rows.map((t) => ({
              taskId: t.id,
              kind: t.kind,
              status: t.status,
              summary: t.summary,
              changedFiles: JSON.parse(t.changed_files_json) as string[],
              createdAt: t.created_at,
              durationMs: t.duration_ms,
            })),
          },
        });
      },
    }),
  ];
}
