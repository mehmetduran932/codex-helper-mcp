import { copyFileSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HelperError } from '../utils/errors.js';
import { git } from './index.js';

export const GIT_REF = /^[A-Za-z0-9._/@~^{}-]{1,200}$/;

export async function branchExists(root: string, branch: string): Promise<boolean> {
  return (
    (await git(root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { allowFail: true })).trim() !==
    ''
  );
}

export async function resolveCommit(root: string, ref: string): Promise<string> {
  if (!GIT_REF.test(ref) || ref.startsWith('-'))
    throw new HelperError('INVALID_INPUT', `Invalid git ref: ${ref}`);
  const out = (
    await git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { allowFail: true })
  ).trim();
  if (!out) throw new HelperError('NOT_FOUND', `Git ref not found: ${ref}`);
  return out;
}

export async function addWorktree(root: string, path: string, branch: string, base: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  await git(root, ['worktree', 'add', '-b', branch, path, base]);
}

export async function removeWorktree(root: string, path: string, force: boolean): Promise<void> {
  await git(root, ['worktree', 'remove', ...(force ? ['--force'] : []), path]);
}

export async function isAncestor(root: string, ancestor: string, descendant: string): Promise<boolean> {
  // `rev-list --count descendant..ancestor` is 0 exactly when ancestor is reachable from descendant
  const ahead = (
    await git(root, ['rev-list', '--count', `${descendant}..${ancestor}`], { allowFail: true })
  ).trim();
  return ahead === '0';
}

export async function commitsAhead(root: string, base: string, branch: string): Promise<number> {
  return Number(
    (await git(root, ['rev-list', '--count', `${base}..${branch}`], { allowFail: true })).trim() || '0',
  );
}

export interface MergeTreeResult {
  conflicts: string[];
  clean: boolean;
}

/** Real three-way merge simulation (git >= 2.38) without touching any working tree. */
export async function mergeTree(root: string, ours: string, theirs: string): Promise<MergeTreeResult> {
  const out = await git(root, ['merge-tree', '--write-tree', '--name-only', ours, theirs], {
    allowFail: true,
  });
  const lines = out.split('\n');
  const conflicts: string[] = [];
  let i = 1; // line 0 is the tree id
  for (; i < lines.length; i++) {
    const l = lines[i] as string;
    if (l === '') break;
    conflicts.push(l);
  }
  const looksLikeTree = /^[0-9a-f]{40,64}$/.test(lines[0] ?? '');
  if (!looksLikeTree)
    throw new HelperError('GIT_ERROR', `git merge-tree failed (git >= 2.38 required): ${out.slice(0, 300)}`);
  return { conflicts, clean: conflicts.length === 0 };
}

/** Untracked, non-ignored files of the main workspace. */
export async function untrackedFiles(cwd: string): Promise<string[]> {
  const out = await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  return out.split('\0').filter(Boolean);
}

/** Copies untracked files into a worktree; symlinks and oversized files are skipped and reported. */
export function copyUntracked(
  srcRoot: string,
  dstRoot: string,
  files: string[],
): { copied: string[]; skipped: string[] } {
  const copied: string[] = [];
  const skipped: string[] = [];
  for (const f of files.slice(0, 500)) {
    const src = join(srcRoot, f);
    const st = lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile() || statSync(src).size > 5 * 1024 * 1024) {
      skipped.push(f);
      continue;
    }
    const dst = join(dstRoot, f);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    copied.push(f);
  }
  skipped.push(...files.slice(500));
  return { copied, skipped };
}
