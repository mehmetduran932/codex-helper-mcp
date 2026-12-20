import { createHash, randomUUID } from 'node:crypto';

export const newId = (): string => randomUUID();

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export const nowIso = (): string => new Date().toISOString();

export function slugify(input: string, max = 40): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (s || 'task').slice(0, max).replace(/-+$/g, '') || 'task';
}
