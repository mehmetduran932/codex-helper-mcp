import { describe, expect, it } from 'vitest';
import { categoryModelDefaults, loadConfig } from '../../src/config/index.js';

describe('default model settings', () => {
  it('leaves model and effort unset by default', () => {
    const cfg = loadConfig({});
    expect(cfg.defaultModel).toBeUndefined();
    expect(cfg.defaultReasoningEffort).toBeUndefined();
  });

  it('reads CODEX_HELPER_MODEL and CODEX_HELPER_REASONING_EFFORT, treating blanks as unset', () => {
    const cfg = loadConfig({ CODEX_HELPER_MODEL: ' gpt-5 ', CODEX_HELPER_REASONING_EFFORT: 'high' });
    expect(cfg.defaultModel).toBe('gpt-5');
    expect(cfg.defaultReasoningEffort).toBe('high');
    expect(loadConfig({ CODEX_HELPER_MODEL: '  ' }).defaultModel).toBeUndefined();
  });
});

describe('per-category model defaults', () => {
  const cfg = loadConfig({
    CODEX_HELPER_MODEL: 'general',
    CODEX_HELPER_REASONING_EFFORT: 'medium',
    CODEX_HELPER_ADVISORY_MODEL: 'advisor',
    CODEX_HELPER_REVIEW_MODEL: 'reviewer',
    CODEX_HELPER_DEV_MODEL: 'coder',
    CODEX_HELPER_DEV_REASONING_EFFORT: 'high',
  });

  it('uses the category setting, falling back to the general default per field', () => {
    expect(categoryModelDefaults(cfg, 'review')).toEqual({ model: 'reviewer', reasoningEffort: 'medium' });
    expect(categoryModelDefaults(cfg, 'development')).toEqual({ model: 'coder', reasoningEffort: 'high' });
  });

  it('uses the advisory setting for advisor tools and the general default for system tools', () => {
    expect(categoryModelDefaults(cfg, 'advisory')).toEqual({ model: 'advisor', reasoningEffort: 'medium' });
    expect(categoryModelDefaults(cfg, 'system')).toEqual({ model: 'general', reasoningEffort: 'medium' });
    expect(categoryModelDefaults(loadConfig({}), 'review')).toEqual({
      model: undefined,
      reasoningEffort: undefined,
    });
  });
});
