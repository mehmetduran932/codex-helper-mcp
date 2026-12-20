import { HelperError } from '../utils/errors.js';
import { execFileSafe } from '../utils/exec.js';

export async function git(
  cwd: string,
  args: string[],
  opts: { allowFail?: boolean; input?: string } = {},
): Promise<string> {
  let r;
  try {
    r = await execFileSafe('git', args, { cwd, timeoutMs: 60_000, input: opts.input });
  } catch (err) {
    throw new HelperError('GIT_ERROR', `Cannot run git: ${(err as Error).message}`);
  }
  if (r.code !== 0 && !opts.allowFail) {
    throw new HelperError(
      'GIT_ERROR',
      `git ${args[0] ?? ''} failed: ${(r.stderr || r.stdout).trim().slice(0, 1000)}`,
      { args },
    );
  }
  return r.stdout;
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    return (await git(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFail: true })).trim() === 'true';
  } catch {
    return false;
  }
}

export async function repoRoot(cwd: string): Promise<string> {
  return (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
}

export async function headRevision(cwd: string): Promise<string | null> {
  const out = (await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true })).trim();
  return out || null;
}

export async function currentBranch(cwd: string): Promise<string | null> {
  const out = (await git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFail: true })).trim();
  return out || null;
}

export interface StatusEntry {
  path: string;
  index: string;
  worktree: string;
}

/** Parses `git status --porcelain=v1 -z` (renames keep the new path). */
export async function status(cwd: string): Promise<StatusEntry[]> {
  const out = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = out.split('\0').filter(Boolean);
  const entries: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as string;
    const x = p[0] ?? ' ';
    const y = p[1] ?? ' ';
    entries.push({ index: x, worktree: y, path: p.slice(3) });
    if (x === 'R' || x === 'C') i++; // skip the original-path record
  }
  return entries;
}

export async function isDirty(cwd: string): Promise<boolean> {
  return (await status(cwd)).length > 0;
}

/**
 * Content fingerprint of every modified/untracked file. Comparing two snapshots yields exactly the
 * files an agent touched, even when the tree was already dirty, without any stash/reset.
 */
export async function snapshotTree(cwd: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!(await isGitRepo(cwd))) return map;
  const entries = await status(cwd);
  for (const e of entries) {
    if (e.index === 'D' || e.worktree === 'D') {
      map.set(e.path, 'deleted');
      continue;
    }
    const h = (await git(cwd, ['hash-object', '--', e.path], { allowFail: true })).trim();
    map.set(e.path, h || 'unreadable');
  }
  return map;
}

export function diffSnapshots(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed = new Set<string>();
  for (const [p, h] of after) if (before.get(p) !== h) changed.add(p);
  for (const p of before.keys()) if (!after.has(p)) changed.add(p); // reverted to clean
  return [...changed].sort();
}

export async function diffText(cwd: string, args: string[] = ['HEAD']): Promise<string> {
  return git(cwd, ['diff', '--no-color', ...args], { allowFail: true });
}

export async function changedSince(cwd: string, base: string): Promise<string[]> {
  const committed = (await git(cwd, ['diff', '--name-only', `${base}`, 'HEAD'], { allowFail: true }))
    .split('\n')
    .filter(Boolean);
  const dirty = (await status(cwd)).map((e) => e.path);
  return [...new Set([...committed, ...dirty])].sort();
}
