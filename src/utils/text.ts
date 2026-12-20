/** Splits large output into a bounded preview plus an offset-based page, so Claude's context is not flooded. */
export interface Page {
  text: string;
  offset: number;
  limit: number;
  total: number;
  nextOffset: number | null;
  truncated: boolean;
}

export function pageText(text: string, offset = 0, limit = 8000): Page {
  const total = text.length;
  const slice = text.slice(offset, offset + limit);
  const next = offset + limit < total ? offset + limit : null;
  return { text: slice, offset, limit, total, nextOffset: next, truncated: next !== null };
}

export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 20) / 2);
  return `${text.slice(0, half)}\n…[${text.length - 2 * half} chars omitted]…\n${text.slice(-half)}`;
}

export function firstLine(text: string, max = 200): string {
  const l = text.trim().split('\n')[0] ?? '';
  return l.length > max ? l.slice(0, max - 1) + '…' : l;
}
