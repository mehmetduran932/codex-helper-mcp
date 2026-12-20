import { existsSync, realpathSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import type { Config } from '../config/index.js';
import type { Store } from '../database/store.js';
import type { WorktreeRow } from '../database/types.js';
import {
  currentBranch,
  diffSnapshots,
  git,
  headRevision,
  isGitRepo,
  repoRoot,
  snapshotTree,
  status,
} from '../git/index.js';
import {
  addWorktree,
  branchExists,
  commitsAhead,
  copyUntracked,
  isAncestor,
  mergeTree,
  removeWorktree,
  resolveCommit,
  untrackedFiles,
} from '../git/worktree.js';
import type { Logger } from '../logger/index.js';
import { isInside } from '../security/paths.js';
import { HelperError } from '../utils/errors.js';
import { execFileSafe } from '../utils/exec.js';
import { sha256, slugify } from '../utils/ids.js';

export interface ConflictReport {
  worktreeId: string;
  branch: string;
  changedFiles: string[];
  /** Files changed both in the worktree and in the main workspace since the base revision. */
  overlapWithMain: string[];
  /** Files with uncommitted edits in the main workspace that the worktree also changed. */
  overlapWithMainDirty: string[];
  /** Real merge conflicts from a simulated 3-way merge of the committed branch state. */
  mergeConflicts: string[];
  /** Files also changed by other active worktrees. */
  overlapWithOtherWorktrees: Array<{ worktreeId: string; files: string[] }>;
  /** Files claimed by tasks working in other workspaces. */
  ownershipOverlap: Array<{ taskId: string; files: string[] }>;
  uncommittedInWorktree: boolean;
  canMerge: boolean;
  reasons: string[];
}

export class WorkspaceService {
  constructor(
    private readonly config: Config,
    private readonly log: Logger,
    private readonly store: Store,
  ) {}

  get(id: string): WorktreeRow {
    const w = this.store.getWorktree(id);
    if (!w) throw new HelperError('NOT_FOUND', `Unknown worktreeId: ${id}`);
    if (w.status === 'removed') throw new HelperError('CONFLICT', `Worktree ${id} was removed.`);
    return w;
  }

  private managedRoot(): string {
    return join(this.config.dataDir, 'worktrees');
  }

  async create(opts: {
    projectPath: string;
    name?: string;
    baseRef?: string;
    includeUncommitted?: boolean;
    taskId?: string;
  }): Promise<{ row: WorktreeRow; warnings: string[] }> {
    const warnings: string[] = [];
    if (!(await isGitRepo(opts.projectPath)))
      throw new HelperError('GIT_ERROR', 'Worktrees need a Git repository.');
    const root = realpathSync(await repoRoot(opts.projectPath));
    if (realpathSync(opts.projectPath) !== root) {
      throw new HelperError(
        'INVALID_INPUT',
        `Worktree tools need projectPath to be the repository root (${root}).`,
      );
    }
    const head = await headRevision(root);
    if (!head)
      throw new HelperError(
        'GIT_ERROR',
        'The repository has no commits yet; commit once before creating worktrees.',
      );
    const baseRevision = opts.baseRef ? await resolveCommit(root, opts.baseRef) : head;
    if (opts.includeUncommitted && baseRevision !== head) {
      throw new HelperError('INVALID_INPUT', 'includeUncommitted needs baseRef to be the current HEAD.');
    }
    const project = this.store.upsertProject(root);

    const slug = slugify(opts.name ?? 'task');
    let branch = `codex/${slug}`;
    for (
      let n = 2;
      (await branchExists(root, branch)) ||
      this.store.listWorktrees(project.id).some((w) => w.branch === branch);
      n++
    ) {
      branch = `codex/${slug}-${n}`;
      if (n > 99) branch = `codex/${slug}-${sha256(String(Math.random())).slice(0, 6)}`;
    }
    const dir = join(
      this.managedRoot(),
      `${basename(root)}-${sha256(root).slice(0, 8)}`,
      branch.replace('codex/', ''),
    );
    await addWorktree(root, dir, branch, baseRevision);
    const path = realpathSync(dir);

    const mainStatus = await status(root);
    let carried = 0;
    let baselineJson: string | null = null;
    if (mainStatus.length && !opts.includeUncommitted) {
      warnings.push(
        `The main workspace has ${mainStatus.length} uncommitted change(s). They are untouched and NOT part of the worktree, which starts from ${baseRevision.slice(0, 10)}. Use includeUncommitted=true to copy them in.`,
      );
    }
    if (mainStatus.length && opts.includeUncommitted) {
      // Copy, never move: the main workspace is read, not modified (no stash/reset/checkout).
      const patch = await git(root, ['diff', '--binary', 'HEAD']);
      if (patch.trim()) await git(path, ['apply', '--binary', '--whitespace=nowarn', '-'], { input: patch });
      const copy = copyUntracked(root, path, await untrackedFiles(root));
      if (copy.skipped.length)
        warnings.push(`Not copied (symlink/too large/limit): ${copy.skipped.slice(0, 10).join(', ')}`);
      carried = 1;
      baselineJson = JSON.stringify([...(await snapshotTree(path))]);
      warnings.push(
        'Uncommitted changes were copied into the worktree. Such worktrees cannot be merged automatically; apply codex_worktree_diff manually.',
      );
    }
    const row = this.store.createWorktree({
      project_id: project.id,
      name: slug,
      branch,
      path,
      base_revision: baseRevision,
      base_branch: await currentBranch(root),
      task_id: opts.taskId ?? null,
      baseline_json: baselineJson,
      carried,
    });
    this.log.info('worktree created', { id: row.id, branch, path });
    return { row, warnings };
  }

  private baseline(w: WorktreeRow): Map<string, string> {
    return new Map(w.baseline_json ? (JSON.parse(w.baseline_json) as Array<[string, string]>) : []);
  }

  /** Files changed by the agent in the worktree (committed since base, or modified relative to the starting state). */
  async changedFiles(w: WorktreeRow): Promise<string[]> {
    const snap = await snapshotTree(w.path);
    const dirty = diffSnapshots(this.baseline(w), snap);
    const committed = (
      await git(w.path, ['diff', '--name-only', w.base_revision, 'HEAD'], { allowFail: true })
    )
      .split('\n')
      .filter(Boolean);
    return [...new Set([...committed, ...dirty])].sort();
  }

  async status(id: string): Promise<{
    worktree: WorktreeRow;
    head: string | null;
    commitsAhead: number;
    changedFiles: string[];
    uncommitted: number;
    activeTasks: string[];
    merged: boolean;
  }> {
    const w = this.get(id);
    if (!existsSync(w.path)) throw new HelperError('CONFLICT', `Worktree directory is missing: ${w.path}`);
    const root = this.rootOf(w);
    const uncommitted = (await status(w.path)).length;
    const active = this.store
      .listTasks({ status: ['queued', 'running', 'blocked'] }, 500)
      .rows.filter((t) => t.worktree_id === id)
      .map((t) => t.id);
    return {
      worktree: w,
      head: await headRevision(w.path),
      commitsAhead: await commitsAhead(root, w.base_revision, w.branch),
      changedFiles: await this.changedFiles(w),
      uncommitted,
      activeTasks: active,
      merged:
        w.status === 'merged' ||
        ((await isAncestor(root, w.branch, 'HEAD')) &&
          (await commitsAhead(root, w.base_revision, w.branch)) > 0),
    };
  }

  private rootOf(w: WorktreeRow): string {
    const p = this.store.getProject(w.project_id);
    if (!p) throw new HelperError('NOT_FOUND', 'Project of worktree is unknown');
    return p.path;
  }

  async diff(id: string, format: 'stat' | 'files' | 'patch'): Promise<string> {
    const w = this.get(id);
    if (format === 'files') return (await this.changedFiles(w)).join('\n');
    const tracked = await git(w.path, [
      'diff',
      '--no-color',
      ...(format === 'stat' ? ['--stat'] : []),
      w.base_revision,
    ]);
    const untracked = (await status(w.path))
      .filter((e) => e.index === '?' && e.worktree === '?')
      .map((e) => e.path);
    let extra = '';
    for (const f of untracked) {
      if (format === 'stat') {
        extra += `\n new file (untracked): ${f}`;
        continue;
      }
      const r = await execFileSafe('git', ['diff', '--no-color', '--no-index', '--', '/dev/null', f], {
        cwd: w.path,
        timeoutMs: 20000,
      });
      extra += r.stdout;
    }
    return tracked + extra;
  }

  async conflictCheck(id: string): Promise<ConflictReport> {
    const w = this.get(id);
    const root = this.rootOf(w);
    const changed = await this.changedFiles(w);
    const reasons: string[] = [];

    const mainChanged = new Set(
      (await git(root, ['diff', '--name-only', w.base_revision, 'HEAD'], { allowFail: true }))
        .split('\n')
        .filter(Boolean),
    );
    const mainDirty = new Set((await status(root)).map((e) => e.path));
    const overlapWithMain = changed.filter((f) => mainChanged.has(f));
    const overlapWithMainDirty = changed.filter((f) => mainDirty.has(f));
    if (overlapWithMain.length) reasons.push(`Main branch also changed: ${overlapWithMain.join(', ')}`);
    if (overlapWithMainDirty.length)
      reasons.push(
        `Uncommitted edits in the main workspace would be at risk: ${overlapWithMainDirty.join(', ')}`,
      );

    let mergeConflicts: string[] = [];
    if ((await commitsAhead(root, w.base_revision, w.branch)) > 0) {
      mergeConflicts = (await mergeTree(root, 'HEAD', w.branch)).conflicts;
      if (mergeConflicts.length) reasons.push(`Merge conflicts: ${mergeConflicts.join(', ')}`);
    } else if (overlapWithMain.length) {
      reasons.push(
        'Uncommitted worktree changes overlap files changed on main; a conflict is likely when merging.',
      );
    }

    const overlapWithOtherWorktrees: ConflictReport['overlapWithOtherWorktrees'] = [];
    for (const other of this.store.listWorktrees(w.project_id)) {
      if (other.id === w.id || other.status !== 'active' || !existsSync(other.path)) continue;
      const files = (await this.changedFiles(other)).filter((f) => changed.includes(f));
      if (files.length) {
        overlapWithOtherWorktrees.push({ worktreeId: other.id, files });
        reasons.push(`Worktree ${other.branch} also changed: ${files.join(', ')}`);
      }
    }

    const ownershipOverlap: ConflictReport['ownershipOverlap'] = [];
    const mine = new Set(
      this.store
        .listTasks({}, 500)
        .rows.filter((t) => t.worktree_id === w.id)
        .map((t) => t.id),
    );
    const byTask = new Map<string, string[]>();
    for (const o of this.store.ownersOf(w.project_id)) {
      if (mine.has(o.task_id)) continue;
      if (changed.some((c) => c === o.path || c.startsWith(o.path.replace(/\/+$/, '') + '/')))
        byTask.set(o.task_id, [...(byTask.get(o.task_id) ?? []), o.path]);
    }
    for (const [taskId, files] of byTask) {
      ownershipOverlap.push({ taskId, files });
      reasons.push(`Task ${taskId} claims: ${files.join(', ')}`);
    }

    const uncommittedInWorktree = (await status(w.path)).length > 0;
    const blocked = mergeConflicts.length > 0 || overlapWithMainDirty.length > 0 || w.carried === 1;
    if (w.carried === 1)
      reasons.push('Worktree carries copied uncommitted changes and cannot be merged automatically.');
    return {
      worktreeId: id,
      branch: w.branch,
      changedFiles: changed,
      overlapWithMain,
      overlapWithMainDirty,
      mergeConflicts,
      overlapWithOtherWorktrees,
      ownershipOverlap,
      uncommittedInWorktree,
      canMerge: !blocked,
      reasons,
    };
  }

  /**
   * Merges the worktree branch into the currently checked-out branch of the main workspace.
   * Never auto-commits the merge unless `commit` is true; refuses when it could endanger user edits.
   */
  async merge(
    id: string,
    opts: { commitMessage?: string; commit?: boolean },
  ): Promise<{ staged: boolean; committed: boolean; mergedFiles: string[]; notes: string[] }> {
    const w = this.get(id);
    const root = this.rootOf(w);
    const notes: string[] = [];
    const report = await this.conflictCheck(id);
    if (!report.canMerge)
      throw new HelperError('CONFLICT', `Merge refused: ${report.reasons.join(' | ')}`, {
        report: report as unknown as Record<string, unknown>,
      });
    const active = (await this.status(id)).activeTasks;
    if (active.length)
      throw new HelperError('CONFLICT', `Tasks are still running in this worktree: ${active.join(', ')}`);

    if ((await status(w.path)).length > 0) {
      const msg = opts.commitMessage ?? `codex: ${w.name}`;
      await git(w.path, ['add', '-A']);
      const hasIdentity = (await git(w.path, ['config', 'user.email'], { allowFail: true })).trim() !== '';
      const identity = hasIdentity
        ? []
        : ['-c', 'user.name=codex-helper', '-c', 'user.email=codex-helper@localhost'];
      await git(w.path, [...identity, 'commit', '-q', '-m', msg]);
      notes.push(
        'Uncommitted worktree changes were committed to the worktree branch (not to your current branch).',
      );
    }
    if ((await commitsAhead(root, w.base_revision, w.branch)) === 0)
      throw new HelperError('CONFLICT', 'The worktree has no changes to merge.');
    const files = (await git(root, ['diff', '--name-only', w.base_revision, w.branch]))
      .split('\n')
      .filter(Boolean);
    const msg = opts.commitMessage ?? `Merge ${w.branch}`;
    const args = ['merge', '--no-ff', ...(opts.commit ? ['-m', msg] : ['--no-commit']), w.branch];
    try {
      await git(root, args);
    } catch (err) {
      // Only abort a merge this call started; `merge --abort` keeps unrelated local edits.
      const mergeHead = existsSync(join(root, '.git', 'MERGE_HEAD'));
      if (mergeHead) await git(root, ['merge', '--abort'], { allowFail: true });
      throw err;
    }
    if (opts.commit) this.store.updateWorktree(id, { status: 'merged' });
    else
      notes.push(
        'Merge is staged but NOT committed. Review with `git diff --cached`, then commit (or `git merge --abort`).',
      );
    return { staged: !opts.commit, committed: Boolean(opts.commit), mergedFiles: files, notes };
  }

  async cleanup(
    id: string,
    opts: { discard?: boolean },
  ): Promise<{ removed: boolean; branchDeleted: boolean; notes: string[] }> {
    const w = this.get(id);
    const root = this.rootOf(w);
    const notes: string[] = [];
    const active = this.store
      .listTasks({ status: ['queued', 'running', 'blocked'] }, 500)
      .rows.filter((t) => t.worktree_id === id);
    if (active.length)
      throw new HelperError(
        'CONFLICT',
        `Tasks are still active in this worktree: ${active.map((t) => t.id).join(', ')}`,
      );
    const abs = resolve(w.path);
    if (!isInside(resolve(this.managedRoot()), abs) || relative(resolve(this.managedRoot()), abs) === '') {
      throw new HelperError(
        'POLICY_VIOLATION',
        'Refusing to remove a directory outside the managed worktree area.',
      );
    }
    const merged = w.status === 'merged' || (await isAncestor(root, w.branch, 'HEAD'));
    const unsavedChanges = existsSync(abs) ? (await status(abs)).length > 0 : false;
    if (!opts.discard && (!merged || unsavedChanges)) {
      throw new HelperError(
        'CONFLICT',
        `Worktree has ${unsavedChanges ? 'uncommitted changes' : 'a branch that is not merged'}; merge it or pass discard=true to throw the work away.`,
      );
    }
    if (existsSync(abs)) await removeWorktree(root, abs, Boolean(opts.discard));
    const del = await git(root, ['branch', opts.discard ? '-D' : '-d', w.branch], { allowFail: true });
    const branchDeleted = !(await branchExists(root, w.branch));
    if (!branchDeleted) notes.push(`Branch ${w.branch} kept (${del.trim() || 'not fully merged'}).`);
    this.store.updateWorktree(id, { status: 'removed' });
    for (const t of this.store.listTasks({}, 1000).rows.filter((x) => x.worktree_id === id))
      this.store.releaseFiles(t.id);
    return { removed: true, branchDeleted, notes };
  }
}
