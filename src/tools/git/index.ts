import { z } from 'zod';
import type { WorktreeRow } from '../../database/types.js';
import { status } from '../../git/index.js';
import { errorResponse } from '../../orchestration/response.js';
import { commonTaskShape, pageShape } from '../../schemas/common.js';
import { resolveProjectPath } from '../../security/paths.js';
import { HelperError } from '../../utils/errors.js';
import { pageText } from '../../utils/text.js';
import { defineTool, emptyResponse, type ToolDef } from '../define.js';

const wtView = (w: WorktreeRow): Record<string, unknown> => ({
  worktreeId: w.id,
  name: w.name,
  branch: w.branch,
  path: w.path,
  baseRevision: w.base_revision,
  baseBranch: w.base_branch,
  status: w.status,
  carriedUncommittedChanges: w.carried === 1,
  createdAt: w.created_at,
});

const REVIEW_KINDS = z.enum([
  'review',
  'security_audit',
  'performance_audit',
  'accessibility_audit',
  'quality_check',
]);

export function gitTools(): ToolDef[] {
  return [
    defineTool({
      name: 'codex_worktree_create',
      title: 'Create worktree',
      description:
        'Create an isolated Git worktree + branch (codex/<name>) for parallel Codex development. Uncommitted changes in the main workspace are never touched; by default the worktree starts from the committed base. includeUncommitted=true copies them in (read-only copy, no stash/reset).',
      input: {
        projectPath: z.string().min(1).describe('Repository root.'),
        name: z
          .string()
          .min(1)
          .max(60)
          .optional()
          .describe(
            'Short name, e.g. "feature-auth" (branch becomes codex/feature-auth, made unique if taken).',
          ),
        baseRef: z.string().max(200).optional().describe('Commit-ish to branch from (default HEAD).'),
        includeUncommitted: z.boolean().optional(),
      },
      readOnly: false,
      handler: async (a, ctx) => {
        const projectPath = resolveProjectPath(a.projectPath, ctx.config);
        const { row, warnings } = await ctx.workspace.create({
          projectPath,
          name: a.name,
          baseRef: a.baseRef,
          includeUncommitted: a.includeUncommitted,
        });
        return emptyResponse(`Worktree ${row.branch} created`, { data: wtView(row), warnings });
      },
    }),
    defineTool({
      name: 'codex_worktree_list',
      title: 'List worktrees',
      description: 'List worktrees managed by this helper with their status.',
      input: { projectPath: z.string().optional(), includeRemoved: z.boolean().optional() },
      readOnly: true,
      handler: (a, ctx) => {
        const projectId = a.projectPath
          ? ctx.store.upsertProject(resolveProjectPath(a.projectPath, ctx.config)).id
          : undefined;
        const rows = ctx.store
          .listWorktrees(projectId)
          .filter((w) => a.includeRemoved || w.status !== 'removed');
        return emptyResponse(`${rows.length} worktree(s)`, { data: { worktrees: rows.map(wtView) } });
      },
    }),
    defineTool({
      name: 'codex_worktree_status',
      title: 'Worktree status',
      description: 'Branch, commits ahead, changed files, uncommitted count and active tasks of a worktree.',
      input: { worktreeId: z.string() },
      readOnly: true,
      handler: async (a, ctx) => {
        const s = await ctx.workspace.status(a.worktreeId);
        return emptyResponse(`${s.changedFiles.length} changed file(s), ${s.commitsAhead} commit(s) ahead`, {
          changedFiles: s.changedFiles,
          data: {
            ...wtView(s.worktree),
            head: s.head,
            commitsAhead: s.commitsAhead,
            uncommitted: s.uncommitted,
            activeTasks: s.activeTasks,
            merged: s.merged,
          },
        });
      },
    }),
    defineTool({
      name: 'codex_worktree_diff',
      title: 'Worktree diff',
      description: 'Diff of a worktree against its base revision (stat, file list, or full patch, paged).',
      input: { worktreeId: z.string(), format: z.enum(['stat', 'files', 'patch']).optional(), ...pageShape },
      readOnly: true,
      handler: async (a, ctx) => {
        const text = await ctx.workspace.diff(a.worktreeId, a.format ?? 'stat');
        const p = pageText(text, a.offset ?? 0, a.limit ?? 8000);
        return emptyResponse(`${p.total} chars of diff`, {
          output: p.text,
          outputTotalChars: p.total,
          outputTruncated: p.truncated,
          nextOffset: p.nextOffset,
        });
      },
    }),
    defineTool({
      name: 'codex_worktree_review',
      title: 'Review a worktree',
      description:
        'Independent read-only Codex review (structured, verified findings) of everything changed in a worktree relative to its base.',
      input: {
        worktreeId: z.string(),
        kind: REVIEW_KINDS.optional(),
        prompt: z.string().max(10_000).optional(),
        model: commonTaskShape.model,
        reasoningEffort: commonTaskShape.reasoningEffort,
        async: commonTaskShape.async,
        timeout: commonTaskShape.timeout,
      },
      readOnly: true,
      handler: async (a, ctx) => {
        const w = ctx.workspace.get(a.worktreeId);
        const project = ctx.store.getProject(w.project_id);
        if (!project) throw new HelperError('NOT_FOUND', 'Project of worktree is unknown');
        return ctx.tasks.submit({
          kind: a.kind ?? 'review',
          userPrompt: `${a.prompt ?? 'Review all changes in this worktree.'} The base revision is ${w.base_revision}: run \`git diff ${w.base_revision}\` and list untracked files with \`git status --porcelain\`.`,
          params: {
            projectPath: project.path,
            worktreeId: w.id,
            worktreeMode: 'readonly',
            model: a.model,
            reasoningEffort: a.reasoningEffort,
            async: a.async,
            timeout: a.timeout,
          },
        });
      },
    }),
    defineTool({
      name: 'codex_worktree_merge',
      title: 'Merge worktree',
      description:
        'Merge a worktree branch into the currently checked-out branch of the main workspace. Needs confirm=true. Refuses on conflicts or when it would endanger uncommitted edits in the main workspace. The merge is staged but NOT committed unless commit=true. Nothing is pushed.',
      input: {
        worktreeId: z.string(),
        confirm: z.literal(true).describe('Must be true: this changes your main workspace.'),
        commit: z.boolean().optional(),
        commitMessage: z.string().max(500).optional(),
      },
      readOnly: false,
      destructive: true,
      handler: async (a, ctx) => {
        const r = await ctx.workspace.merge(a.worktreeId, {
          commit: a.commit,
          commitMessage: a.commitMessage,
        });
        return emptyResponse(r.committed ? 'Merged and committed' : 'Merge staged, not committed', {
          changedFiles: r.mergedFiles,
          warnings: r.notes,
          data: r,
        });
      },
    }),
    defineTool({
      name: 'codex_worktree_cleanup',
      title: 'Remove worktree',
      description:
        'Remove a worktree and its branch. Refuses when work is unmerged or uncommitted unless discard=true. Only touches the helper-managed worktree directory.',
      input: { worktreeId: z.string(), discard: z.boolean().optional() },
      readOnly: false,
      destructive: true,
      handler: async (a, ctx) => {
        const r = await ctx.workspace.cleanup(a.worktreeId, { discard: a.discard });
        return emptyResponse(
          r.branchDeleted ? 'Worktree and branch removed' : 'Worktree removed, branch kept',
          { warnings: r.notes, data: r },
        );
      },
    }),
    defineTool({
      name: 'codex_changed_files',
      title: 'Changed files and owners',
      description:
        'Files changed in a project workspace (or a worktree) with the Codex task that owns each file, so concurrent edits can be spotted.',
      input: { projectPath: z.string().optional(), worktreeId: z.string().optional() },
      readOnly: true,
      handler: async (a, ctx) => {
        let files: string[];
        let projectId: string;
        if (a.worktreeId) {
          const w = ctx.workspace.get(a.worktreeId);
          files = await ctx.workspace.changedFiles(w);
          projectId = w.project_id;
        } else if (a.projectPath) {
          const root = resolveProjectPath(a.projectPath, ctx.config);
          files = (await status(root)).map((e) => e.path).sort();
          projectId = ctx.store.upsertProject(root).id;
        } else throw new HelperError('INVALID_INPUT', 'Provide projectPath or worktreeId');
        const owners = ctx.store.ownersOf(projectId);
        const withOwners = files.map((f) => ({
          file: f,
          ownerTasks: owners
            .filter((o) => f === o.path || f.startsWith(o.path.replace(/\/+$/, '') + '/'))
            .map((o) => o.task_id),
        }));
        return emptyResponse(`${files.length} changed file(s)`, {
          changedFiles: files,
          data: { files: withOwners },
        });
      },
    }),
    defineTool({
      name: 'codex_conflict_check',
      title: 'Conflict check',
      description:
        'Check whether worktrees can be merged: overlap with main, overlap with uncommitted edits, simulated 3-way merge conflicts (no files touched), overlap between worktrees and task file claims.',
      input: { worktreeId: z.string().optional(), projectPath: z.string().optional() },
      readOnly: true,
      handler: async (a, ctx) => {
        let list: WorktreeRow[];
        if (a.worktreeId) list = [ctx.workspace.get(a.worktreeId)];
        else if (a.projectPath) {
          const project = ctx.store.upsertProject(resolveProjectPath(a.projectPath, ctx.config));
          list = ctx.store.listWorktrees(project.id).filter((w) => w.status === 'active');
        } else return errorResponse('INVALID_INPUT', 'Provide worktreeId or projectPath');
        const reports = [];
        for (const w of list) reports.push(await ctx.workspace.conflictCheck(w.id));
        const blocked = reports.filter((r) => !r.canMerge).length;
        return emptyResponse(`${reports.length} worktree(s) checked, ${blocked} blocked`, {
          data: { reports },
        });
      },
    }),
  ];
}
