import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEnv, type TestEnv } from '../helpers/env.js';

let env: TestEnv;
beforeEach(async () => {
  env = await makeEnv({ defaultModel: 'env-general' });
});
afterEach(async () => {
  await env.close();
});

type Settings = Record<string, Record<string, { value: string | null; source: string }>>;
const settings = (r: { data?: unknown }): Settings => (r.data as { settings: Settings }).settings;

describe('runtime model settings', () => {
  it('shows environment values and unset scopes', async () => {
    const s = settings(await env.call('codex_model_settings_get'));
    expect(s['default']?.['model']).toEqual({ value: 'env-general', source: 'environment' });
    expect(s['review']?.['model']).toEqual({ value: null, source: 'unset' });
  });

  it('applies review and development models to the matching tools on the next task', async () => {
    const set = await env.call('codex_model_settings_set', {
      scope: 'review',
      model: 'reviewer',
      reasoningEffort: 'high',
    });
    expect(set.success).toBe(true);
    await env.call('codex_model_settings_set', { scope: 'development', model: 'coder' });

    await env.call('codex_review', { projectPath: env.repo });
    await env.call('codex_fix', { projectPath: env.repo, prompt: 'fix it' });
    await env.call('codex_ask', { projectPath: env.repo, prompt: 'hi' });

    expect(env.mock.calls[0]?.model).toBe('reviewer');
    expect(env.mock.calls[0]?.reasoningEffort).toBe('high');
    expect(env.mock.calls[1]?.model).toBe('coder');
    expect(env.mock.calls[2]?.model).toBe('env-general');
  });

  it('lets a call parameter win, and clearing with null restores the environment default', async () => {
    await env.call('codex_model_settings_set', { scope: 'review', model: 'reviewer' });
    await env.call('codex_review', { projectPath: env.repo, model: 'explicit' });
    expect(env.mock.calls[0]?.model).toBe('explicit');

    const cleared = await env.call('codex_model_settings_set', { scope: 'review', model: null });
    expect(settings(cleared)['review']?.['model']?.source).toBe('unset');
    await env.call('codex_review', { projectPath: env.repo });
    expect(env.mock.calls[1]?.model).toBe('env-general');
  });

  it('rejects empty and malformed input without storing anything', async () => {
    expect((await env.call('codex_model_settings_set', { scope: 'review' })).success).toBe(false);
    const bad = await env.call('codex_model_settings_set', {
      scope: 'review',
      model: 'ok-model',
      reasoningEffort: 'high; rm -rf',
    });
    expect(bad.success).toBe(false);
    const s = settings(await env.call('codex_model_settings_get'));
    expect(s['review']?.['model']?.source).toBe('unset');
  });
});

describe('advisory scope', () => {
  it('applies to advisor tools only and falls back to default when cleared', async () => {
    await env.call('codex_model_settings_set', {
      scope: 'advisory',
      model: 'advisor-model',
      reasoningEffort: 'low',
    });
    await env.call('codex_ask', { projectPath: env.repo, prompt: 'hi' });
    await env.call('codex_review', { projectPath: env.repo });
    expect(env.mock.calls[0]?.model).toBe('advisor-model');
    expect(env.mock.calls[0]?.reasoningEffort).toBe('low');
    expect(env.mock.calls[1]?.model).toBe('env-general');

    await env.call('codex_model_settings_set', { scope: 'advisory', model: null, reasoningEffort: null });
    await env.call('codex_ask', { projectPath: env.repo, prompt: 'again' });
    expect(env.mock.calls[2]?.model).toBe('env-general');
  });
});
