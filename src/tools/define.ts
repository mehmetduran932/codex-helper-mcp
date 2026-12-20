import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Config } from '../config/index.js';
import type { Store } from '../database/store.js';
import type { Logger } from '../logger/index.js';
import { errorResponse, type ToolResponse } from '../orchestration/response.js';
import type { TaskService } from '../orchestration/task-service.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { responseShape } from '../schemas/common.js';
import { redactDeep } from '../security/redact.js';
import { HelperError, toErrorMessage } from '../utils/errors.js';
import type { UsageService } from '../providers/usage.js';
import type { ReviewLoopService } from '../orchestration/review-loop.js';
import type { WorkspaceService } from '../workspace/index.js';

export interface ToolContext {
  config: Config;
  log: Logger;
  store: Store;
  providers: ProviderRegistry;
  tasks: TaskService;
  workspace: WorkspaceService;
  reviewLoop: ReviewLoopService;
  usage: UsageService;
  startedAt: number;
  /** Convenience accessor so tools do not reach into TaskService internals. */
  scheduler(): TaskService['scheduler'];
}

export type ToolHandler<S extends z.ZodRawShape> = (
  args: z.infer<z.ZodObject<S>>,
  ctx: ToolContext,
) => Promise<ToolResponse> | ToolResponse;

/** Type-erased tool definition stored in the registry. */
export interface ToolDef {
  name: string;
  title: string;
  description: string;
  input: z.ZodRawShape;
  readOnly: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  handler: (args: never, ctx: ToolContext) => Promise<ToolResponse> | ToolResponse;
}

export interface ToolDefInput<S extends z.ZodRawShape> extends Omit<ToolDef, 'input' | 'handler'> {
  input: S;
  handler: ToolHandler<S>;
}

export function defineTool<S extends z.ZodRawShape>(def: ToolDefInput<S>): ToolDef {
  return def as unknown as ToolDef;
}

export function emptyResponse(summary: string, extra: Partial<ToolResponse> = {}): ToolResponse {
  return {
    success: true,
    status: 'ok',
    summary,
    changedFiles: [],
    testResults: [],
    findings: [],
    warnings: [],
    errors: [],
    ...extra,
  };
}

export function toCallResult(res: ToolResponse): CallToolResult {
  const safe = redactDeep(res);
  return {
    content: [{ type: 'text', text: JSON.stringify(safe) }],
    structuredContent: safe as unknown as Record<string, unknown>,
    isError:
      !safe.success &&
      (safe.status === 'error' ||
        safe.errors.length > 0 ||
        ['failed', 'cancelled', 'timed_out', 'interrupted'].includes(safe.status)),
  };
}

export function registerTools(server: McpServer, ctx: ToolContext, defs: ToolDef[]): void {
  const seen = new Set<string>();
  for (const def of defs) {
    if (seen.has(def.name)) throw new Error(`Duplicate tool name: ${def.name}`);
    seen.add(def.name);
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.input,
        outputSchema: responseShape,
        annotations: {
          readOnlyHint: def.readOnly,
          destructiveHint: def.destructive ?? false,
          idempotentHint: def.idempotent ?? def.readOnly,
          openWorldHint: false,
        },
      },
      async (args: unknown) => {
        const started = Date.now();
        try {
          const res = await def.handler(args as never, ctx);
          ctx.log.debug('tool ok', { tool: def.name, ms: Date.now() - started });
          return toCallResult(res);
        } catch (err) {
          ctx.log.warn('tool error', { tool: def.name, err: toErrorMessage(err) });
          if (err instanceof HelperError) return toCallResult(errorResponse(err.code, err.message));
          if (err instanceof z.ZodError)
            return toCallResult(
              errorResponse(
                'INVALID_INPUT',
                err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
              ),
            );
          return toCallResult(errorResponse('INTERNAL', toErrorMessage(err)));
        }
      },
    );
  }
}
