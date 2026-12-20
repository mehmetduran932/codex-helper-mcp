import type { TaskRow } from '../database/types.js';
import type { Finding, TestResult, VerifiedFinding } from '../schemas/common.js';
import { pageText } from '../utils/text.js';

export interface ToolResponse {
  success: boolean;
  taskId?: string;
  sessionId?: string;
  status: string;
  provider?: string;
  summary: string;
  output?: string;
  outputTruncated?: boolean;
  outputTotalChars?: number;
  nextOffset?: number | null;
  changedFiles: string[];
  testResults: TestResult[];
  findings: Array<Finding | VerifiedFinding>;
  warnings: string[];
  errors: Array<{ code: string; message: string }>;
  durationMs?: number;
  data?: unknown;
}

export interface StoredResult {
  final_response: string | null;
  findings_json: string;
  usage_json: string | null;
  structured_json: string | null;
}

const OK_STATUSES = new Set(['completed']);

export function responseFromTask(
  task: TaskRow,
  result: StoredResult | undefined,
  page: { offset?: number; limit?: number; includeOutput?: boolean } = {},
  extraWarnings: string[] = [],
): ToolResponse {
  const structured = result?.structured_json
    ? (JSON.parse(result.structured_json) as {
        warnings?: string[];
        errors?: Array<{ code: string; message: string }>;
        testResults?: TestResult[];
      })
    : {};
  const errors = [...(structured.errors ?? [])];
  if (task.error_code && !errors.some((e) => e.code === task.error_code))
    errors.push({ code: task.error_code, message: task.error_summary ?? task.error_code });
  const res: ToolResponse = {
    success: OK_STATUSES.has(task.status) && errors.length === 0,
    taskId: task.id,
    sessionId: task.session_id ?? undefined,
    status: task.status,
    provider: task.provider,
    summary: task.summary ?? defaultSummary(task),
    changedFiles: JSON.parse(task.changed_files_json) as string[],
    testResults: structured.testResults ?? (JSON.parse(task.test_results_json) as TestResult[]),
    findings: result ? (JSON.parse(result.findings_json) as Finding[]) : [],
    warnings: [...(structured.warnings ?? []), ...extraWarnings],
    errors,
    durationMs: task.duration_ms ?? undefined,
  };
  if (page.includeOutput !== false && result?.final_response) {
    const p = pageText(result.final_response, page.offset ?? 0, page.limit ?? 8000);
    res.output = p.text;
    res.outputTotalChars = p.total;
    res.outputTruncated = p.truncated;
    res.nextOffset = p.nextOffset;
  }
  return res;
}

function defaultSummary(t: TaskRow): string {
  switch (t.status) {
    case 'queued':
      return 'Task is queued.';
    case 'blocked':
      return 'Task is waiting for its dependencies.';
    case 'running':
      return 'Task is running. Use codex_task_wait or codex_task_status to follow it.';
    case 'completed':
      return 'Task completed.';
    default:
      return `Task ${t.status}${t.error_summary ? `: ${t.error_summary}` : ''}`;
  }
}

export function errorResponse(
  code: string,
  message: string,
  extra: Partial<ToolResponse> = {},
): ToolResponse {
  return {
    success: false,
    status: 'error',
    summary: message,
    changedFiles: [],
    testResults: [],
    findings: [],
    warnings: [],
    errors: [{ code, message }],
    ...extra,
  };
}
