import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { Config } from '../config/index.js';
import { HelperError } from '../utils/errors.js';

export function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Resolve the real path of the deepest existing ancestor, then re-append the missing tail. */
export function realpathLoose(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
  return resolve(realpathSync(cur), ...tail);
}

/**
 * Validates a project directory supplied by a client: absolute, exists, is a directory,
 * and (when configured) located inside one of the allowed roots after symlink resolution.
 */
export function resolveProjectPath(input: string, config: Pick<Config, 'allowedRoots'>): string {
  if (input.includes('\0')) throw new HelperError('INVALID_INPUT', 'projectPath contains a NUL byte');
  if (!isAbsolute(input))
    throw new HelperError('INVALID_INPUT', `projectPath must be an absolute path: ${input}`);
  if (!existsSync(input)) throw new HelperError('NOT_FOUND', `projectPath does not exist: ${input}`);
  const real = realpathSync(input);
  if (!statSync(real).isDirectory())
    throw new HelperError('INVALID_INPUT', `projectPath is not a directory: ${input}`);
  if (config.allowedRoots.length > 0) {
    const roots = config.allowedRoots.map((r) => (existsSync(r) ? realpathSync(r) : r));
    if (!roots.some((r) => isInside(r, real))) {
      throw new HelperError('PATH_NOT_ALLOWED', `projectPath is outside the allowed roots: ${input}`, {
        allowedRoots: roots,
      });
    }
  }
  return real;
}

/**
 * Resolves a project-relative (or absolute-but-inside) path and guarantees the real location
 * stays within the project root: blocks `..` traversal, NUL bytes and escaping symlinks.
 * Returns the POSIX-style path relative to root.
 */
export function resolveInside(root: string, input: string): string {
  if (input.includes('\0')) throw new HelperError('INVALID_INPUT', 'Path contains a NUL byte');
  const realRoot = realpathSync(root);
  const abs = isAbsolute(input) ? resolve(input) : resolve(realRoot, input);
  if (!isInside(realRoot, abs) && !isInside(root, abs)) {
    throw new HelperError('PATH_NOT_ALLOWED', `Path escapes the project root: ${input}`);
  }
  const real = realpathLoose(abs);
  if (!isInside(realRoot, real)) {
    throw new HelperError('PATH_NOT_ALLOWED', `Path resolves outside the project root (symlink?): ${input}`);
  }
  return relative(realRoot, real).split(sep).join('/');
}

export function resolveAllInside(root: string, inputs: string[] | undefined): string[] {
  return (inputs ?? []).map((p) => resolveInside(root, p));
}

/** True if `file` (relative POSIX path) is covered by `scope` (file or directory prefix). */
export function coveredBy(scope: string, file: string): boolean {
  const s = scope.replace(/\/+$/, '');
  return s === '' || s === '.' || file === s || file.startsWith(s + '/');
}
