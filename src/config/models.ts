import type { Config } from './index.js';
import { HelperError } from '../utils/errors.js';

/**
 * Runtime model selection. Values set through the MCP tools are stored in the helper's `configuration` table and win
 * over the CODEX_HELPER_*MODEL environment defaults; they are read on every task, so no restart is needed.
 */
export const MODEL_SCOPES = ['default', 'advisory', 'review', 'development'] as const;
export type ModelScope = (typeof MODEL_SCOPES)[number];
export const MODEL_FIELDS = ['model', 'reasoningEffort'] as const;
export type ModelField = (typeof MODEL_FIELDS)[number];

interface ConfigKv {
  getConfig(key: string): string | undefined;
  setConfig(key: string, value: string): void;
}

type ModelConfigKey =
  | 'defaultModel'
  | 'defaultReasoningEffort'
  | 'advisoryModel'
  | 'advisoryReasoningEffort'
  | 'reviewModel'
  | 'reviewReasoningEffort'
  | 'developmentModel'
  | 'developmentReasoningEffort';
export type ModelConfig = Pick<Config, ModelConfigKey>;

const CONFIG_KEY: Record<ModelScope, Record<ModelField, ModelConfigKey>> = {
  default: { model: 'defaultModel', reasoningEffort: 'defaultReasoningEffort' },
  advisory: { model: 'advisoryModel', reasoningEffort: 'advisoryReasoningEffort' },
  review: { model: 'reviewModel', reasoningEffort: 'reviewReasoningEffort' },
  development: { model: 'developmentModel', reasoningEffort: 'developmentReasoningEffort' },
};

const storeKey = (scope: ModelScope, field: ModelField): string => `models.${scope}.${field}`;

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const EFFORT_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function validateModelValue(field: ModelField, value: string): string {
  const v = value.trim();
  if (!(field === 'model' ? MODEL_RE : EFFORT_RE).test(v)) {
    throw new HelperError('INVALID_INPUT', `Invalid ${field}: "${value}"`);
  }
  return v;
}

/** Stores a runtime override; `null` removes it so the environment default (or Codex's own default) applies again. */
export function setModelSetting(
  store: ConfigKv,
  scope: ModelScope,
  field: ModelField,
  value: string | null,
): void {
  store.setConfig(storeKey(scope, field), value === null ? '' : validateModelValue(field, value));
}

function runtimeValue(store: ConfigKv, scope: ModelScope, field: ModelField): string | undefined {
  return store.getConfig(storeKey(scope, field)) || undefined;
}

/** Environment config with the runtime overrides applied on top. */
export function withModelOverrides<C extends ModelConfig>(config: C, store: ConfigKv): C {
  const out = { ...config };
  for (const scope of MODEL_SCOPES) {
    for (const field of MODEL_FIELDS) {
      const k = CONFIG_KEY[scope][field];
      out[k] = runtimeValue(store, scope, field) ?? config[k];
    }
  }
  return out;
}

export type SettingSource = 'runtime' | 'environment' | 'unset';
export interface ModelSettingView {
  value: string | null;
  source: SettingSource;
}

/** What each scope is set to, and where the value comes from. `unset` means Codex's own default is used. */
export function describeModelSettings(
  config: ModelConfig,
  store: ConfigKv,
): Record<ModelScope, Record<ModelField, ModelSettingView>> {
  const view = {} as Record<ModelScope, Record<ModelField, ModelSettingView>>;
  for (const scope of MODEL_SCOPES) {
    view[scope] = {} as Record<ModelField, ModelSettingView>;
    for (const field of MODEL_FIELDS) {
      const runtime = runtimeValue(store, scope, field);
      const env = config[CONFIG_KEY[scope][field]];
      view[scope][field] = runtime
        ? { value: runtime, source: 'runtime' }
        : env
          ? { value: env, source: 'environment' }
          : { value: null, source: 'unset' };
    }
  }
  return view;
}
