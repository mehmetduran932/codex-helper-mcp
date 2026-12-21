import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { publicConfig } from '../../config/index.js';
import {
  describeModelSettings,
  MODEL_SCOPES,
  setModelSetting,
  validateModelValue,
  withModelOverrides,
} from '../../config/models.js';
import { authStatus, listModels } from '../../providers/codex-info.js';
import { codexVersion } from '../../providers/codex-binary.js';
import { assessAvailability } from '../../providers/usage.js';
import { KINDS } from '../../orchestration/kinds.js';
import { HelperError, toErrorMessage } from '../../utils/errors.js';
import { defineTool, emptyResponse, type ToolContext, type ToolDef } from '../define.js';

const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  version: string;
  dependencies: Record<string, string>;
};
export const SERVER_VERSION = pkg.version;

export function systemTools(): ToolDef[] {
  return [
    defineTool({
      name: 'codex_health',
      title: 'Codex helper health',
      description:
        'Check that the helper, its database and the Codex providers are usable, and show scheduler load. Call this first if anything misbehaves.',
      input: {},
      readOnly: true,
      handler: async (_a, ctx) => {
        const providers = await Promise.all(
          ctx.providers
            .list()
            .map(async (p) => ({ id: p.id, experimental: p.experimental, ...(await p.probe()) })),
        );
        let db = 'ok';
        try {
          ctx.store.getConfig('health');
        } catch (err) {
          db = `error: ${toErrorMessage(err)}`;
        }
        const queued = ctx.store.tasksByStatus(['queued', 'blocked']).length;
        const healthy = db === 'ok' && providers.some((p) => p.available && p.id === ctx.config.provider);
        return emptyResponse(healthy ? 'Healthy' : 'Degraded: see data', {
          success: healthy,
          status: healthy ? 'ok' : 'degraded',
          data: {
            server: {
              version: SERVER_VERSION,
              node: process.version,
              pid: process.pid,
              uptimeSec: Math.round((Date.now() - ctx.startedAt) / 1000),
            },
            database: db,
            providers,
            defaultProvider: ctx.config.provider,
            scheduler: {
              running: ctx.tasks.scheduler.runningCount,
              queued,
              concurrency: ctx.config.maxConcurrency,
              rateLimitCooldownMs: ctx.tasks.scheduler.cooldownRemainingMs,
            },
          },
          errors: healthy
            ? []
            : [{ code: 'DEGRADED', message: 'Default provider unavailable or database error' }],
        });
      },
    }),
    defineTool({
      name: 'codex_version',
      title: 'Versions',
      description: 'Versions of this MCP server, Node.js, the Codex CLI in use and the Codex SDK.',
      input: {},
      readOnly: true,
      handler: async (_a, ctx) => {
        let cli: string | { error: string };
        try {
          cli = await codexVersion(ctx.providers.binary);
        } catch (err) {
          cli = { error: toErrorMessage(err) };
        }
        return emptyResponse('Versions', {
          data: {
            server: SERVER_VERSION,
            node: process.version,
            codexCli: cli,
            codexBinarySource: ctx.providers.binary.source,
            codexSdk: pkg.dependencies['@openai/codex-sdk'],
          },
        });
      },
    }),
    defineTool({
      name: 'codex_auth_status',
      title: 'Codex login status',
      description:
        'Report whether the local Codex CLI is logged in (via `codex login status`). Uses the existing ChatGPT subscription session; no API key needed and no credentials are read.',
      input: {},
      readOnly: true,
      handler: async (_a, ctx) => {
        const s = await authStatus(ctx.providers.binary);
        return emptyResponse(s.loggedIn ? `Logged in (${s.method})` : 'Not logged in', {
          success: s.loggedIn,
          status: s.loggedIn ? 'ok' : 'auth_required',
          data: s,
          errors: s.loggedIn ? [] : [{ code: 'AUTH_REQUIRED', message: s.hint ?? 'Not logged in' }],
        });
      },
    }),
    defineTool({
      name: 'codex_capabilities',
      title: 'Capabilities',
      description:
        'What this helper can do: providers and their capabilities, task kinds, agent modes, sandbox limits, concurrency. Use to plan delegation. With discover=true it also probes the installed Codex (version, which providers actually start, live model catalog).',
      input: {
        discover: z
          .boolean()
          .optional()
          .describe('Probe the installed Codex and the live model catalog (slower, spawns codex).'),
      },
      readOnly: true,
      handler: async (a, ctx) => {
        const discovery = a.discover ? await discover(ctx) : undefined;
        return emptyResponse('Capabilities', {
          data: {
            ...(discovery ? { discovery } : {}),
            providers: ctx.providers.list().map((p) => p.capabilities()),
            defaultProvider: ctx.config.provider,
            taskKinds: Object.values(KINDS).map((k) => ({
              kind: k.name,
              category: k.category,
              defaultSandbox: k.defaultSandbox,
              output: k.output,
            })),
            executionModes: {
              advisor: 'Claude develops, Codex advises (read-only)',
              reviewer: "Codex reviews Claude's code (read-only)",
              developer: 'Codex writes code in an allowed workspace',
              collaborative: 'Parallel work on separate modules in isolated worktrees',
              debate: 'Independent solutions compared on explicit criteria (read-only)',
              debug: 'Codex acts as second developer on a hard bug',
              auto: 'Claude picks (see codex_recommend_mode)',
            },
            limits: {
              maxSandbox: ctx.config.maxSandbox,
              networkAllowed: ctx.config.allowNetwork,
              maxConcurrency: ctx.config.maxConcurrency,
              maxReviewIterations: ctx.config.maxReviewIterations,
              allowedRoots: ctx.config.allowedRoots,
            },
            transports: ctx.config.http ? ['stdio', 'streamable-http'] : ['stdio'],
          },
        });
      },
    }),
    defineTool({
      name: 'codex_list_models',
      title: 'List Codex models',
      description:
        'Live model catalog from the installed Codex CLI, with the reasoning efforts each model supports. Use these values for the model/reasoningEffort parameters.',
      input: { includeHidden: z.boolean().optional() },
      readOnly: true,
      handler: async (a, ctx) => {
        try {
          const models = await listModels(ctx.providers.binary, a.includeHidden ?? false);
          return emptyResponse(`${models.length} model(s)`, { data: { models } });
        } catch (err) {
          return emptyResponse('Could not read the model catalog', {
            success: false,
            status: 'error',
            errors: [{ code: 'PROVIDER_UNAVAILABLE', message: toErrorMessage(err) }],
          });
        }
      },
    }),
    defineTool({
      name: 'codex_model_settings_get',
      title: 'Model settings',
      description:
        'Which Codex model and reasoning effort are used by default, for advisor tools, review/audit tools and development tools, and whether each value comes from a runtime setting, the environment, or Codex itself. A model/reasoningEffort passed to a tool call always wins over these.',
      input: {},
      readOnly: true,
      handler: (_a, ctx) =>
        emptyResponse('Model settings', {
          data: {
            settings: describeModelSettings(withModelOverrides(ctx.config, ctx.store), ctx.store),
            precedence:
              'call parameter > session > category setting (advisory/review/development) > default setting > Codex default',
          },
        }),
    }),
    defineTool({
      name: 'codex_model_settings_set',
      title: 'Set model settings',
      description:
        'Choose the Codex model and reasoning effort used by default. scope "advisory" covers advisor tools (ask, second opinion, architecture, debug, ...), "review" covers review/audit tools, "development" covers implement/fix/refactor/etc., "default" covers everything else and is the fallback for the other three. Takes effect on the next task, no restart. Pass null to clear a value. Discover valid values with codex_list_models.',
      input: {
        scope: z.enum(MODEL_SCOPES).describe('advisory | review | development | default'),
        model: z.string().max(100).nullable().optional().describe('Model id, or null to clear.'),
        reasoningEffort: z
          .string()
          .max(32)
          .nullable()
          .optional()
          .describe('Reasoning effort, or null to clear.'),
      },
      readOnly: false,
      idempotent: true,
      handler: async (a, ctx) => {
        if (a.model === undefined && a.reasoningEffort === undefined) {
          throw new HelperError('INVALID_INPUT', 'Pass model and/or reasoningEffort (null clears a value).');
        }
        const warnings: string[] = [];
        // Validate first so nothing is stored when one of the two values is invalid.
        const model =
          a.model === undefined || a.model === null ? a.model : validateModelValue('model', a.model);
        const effort =
          a.reasoningEffort === undefined || a.reasoningEffort === null
            ? a.reasoningEffort
            : validateModelValue('reasoningEffort', a.reasoningEffort);
        try {
          const catalog = await listModels(ctx.providers.binary, true);
          const chosen = model
            ? catalog.find((m) => m.id === model)
            : catalog.find(
                (m) =>
                  m.id ===
                  describeModelSettings(withModelOverrides(ctx.config, ctx.store), ctx.store)[a.scope].model
                    .value,
              );
          if (model && !chosen)
            warnings.push(`Model "${model}" is not in the Codex catalog (codex_list_models).`);
          if (effort && chosen && !chosen.reasoningEfforts.includes(effort)) {
            warnings.push(
              `Reasoning effort "${effort}" is not listed for ${chosen.id} (supported: ${chosen.reasoningEfforts.join(', ')}).`,
            );
          }
        } catch {
          warnings.push('Could not read the Codex model catalog, so the values were not checked against it.');
        }
        if (model !== undefined) setModelSetting(ctx.store, a.scope, 'model', model);
        if (effort !== undefined) setModelSetting(ctx.store, a.scope, 'reasoningEffort', effort);
        return emptyResponse(`Updated ${a.scope} model settings`, {
          warnings,
          data: { settings: describeModelSettings(withModelOverrides(ctx.config, ctx.store), ctx.store) },
        });
      },
    }),
    defineTool({
      name: 'codex_config_get',
      title: 'Helper configuration',
      description:
        'Effective helper configuration (secrets redacted) and persisted overrides. Does not read Codex credential files.',
      input: { key: z.string().max(100).optional().describe('Return only this top-level key.') },
      readOnly: true,
      handler: (a, ctx) => {
        const cfg = publicConfig(ctx.config);
        const data = a.key ? { [a.key]: (cfg as Record<string, unknown>)[a.key] } : cfg;
        return emptyResponse('Configuration', { data });
      },
    }),
    defineTool({
      name: 'codex_usage',
      title: 'Codex usage',
      description:
        'Token usage measured by this helper plus official account usage/rate limits when the Codex app-server exposes them (never estimated). Call this BEFORE delegating sizeable work: `availability` says whether Codex has enough quota left (ok / low / blocked / unknown), whether work of the given workSize should be delegated, and what to do instead.',
      input: {
        workSize: z
          .enum(['small', 'medium', 'large'])
          .optional()
          .describe(
            'How big the work you plan to delegate is: small (one-file fix), medium (default), large (feature, review loop, parallel tasks).',
          ),
      },
      readOnly: true,
      handler: async (a, ctx) => {
        const official = await ctx.usage.official();
        const cooldownMs = ctx.tasks.scheduler.cooldownRemainingMs;
        const availability = assessAvailability({
          official,
          cooldownMs,
          lowRemainingPercent: ctx.config.lowLimitPercent,
          workSize: a.workSize,
        });
        return emptyResponse(`Usage: ${availability.level}. ${availability.advice}`, {
          data: {
            availability,
            measuredByHelper: ctx.usage.local(),
            official,
            rateLimitCooldownMs: cooldownMs,
          },
        });
      },
    }),
  ];
}

async function discover(ctx: ToolContext): Promise<Record<string, unknown>> {
  const probes = await Promise.all(
    ctx.providers.list().map(async (p) => ({ id: p.id, experimental: p.experimental, ...(await p.probe()) })),
  );
  let models: Array<{ id: string; reasoningEfforts: string[] }> | { unavailable: string };
  try {
    models = (await listModels(ctx.providers.binary)).map((m) => ({
      id: m.id,
      reasoningEfforts: m.reasoningEfforts,
    }));
  } catch (err) {
    models = { unavailable: toErrorMessage(err) };
  }
  return {
    binary: { source: ctx.providers.binary.source },
    providers: probes,
    appServerEnabled: ctx.config.enableAppServer,
    models,
    note: 'Parameters not offered by a provider (see capabilities.providers) are rejected, never silently ignored.',
  };
}
