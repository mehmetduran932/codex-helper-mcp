import { describe, expect, it } from 'vitest';
import { assessAvailability, type OfficialUsage } from '../../src/providers/usage.js';

const official = (snapshot: Record<string, unknown>, extra: Record<string, unknown> = {}): OfficialUsage => ({
  available: true,
  data: { rateLimits: { rateLimits: snapshot, ...extra }, tokenUsage: { unavailable: 'n/a' } },
});
const used = (usedPercent: number) => ({
  primary: { usedPercent, windowDurationMins: 300, resetsAt: 1_900_000_000 },
});
const base = { cooldownMs: 0, lowRemainingPercent: 20 };

describe('assessAvailability', () => {
  it('is ok with plenty of quota and exposes the window', () => {
    const a = assessAvailability({ ...base, official: official(used(12)) });
    expect(a.level).toBe('ok');
    expect(a.canDelegate).toBe(true);
    expect(a.windows[0]).toMatchObject({
      name: 'primary',
      usedPercent: 12,
      remainingPercent: 88,
      windowMinutes: 300,
    });
    expect(a.windows[0]?.resetsAt).toBe(new Date(1_900_000_000_000).toISOString());
  });

  it('blocks everything during the scheduler cool-down, even when limits are unreadable', () => {
    const a = assessAvailability({
      ...base,
      cooldownMs: 5 * 60_000,
      official: { available: false, reason: 'no app-server' },
    });
    expect(a.level).toBe('blocked');
    expect(a.canDelegate).toBe(false);
    expect(a.reasons.join(' ')).toContain('5 more minute');
  });

  it('allows only small work when quota is low', () => {
    const o = official(used(90));
    expect(assessAvailability({ ...base, official: o, workSize: 'small' })).toMatchObject({
      level: 'low',
      canDelegate: true,
    });
    expect(assessAvailability({ ...base, official: o, workSize: 'medium' }).canDelegate).toBe(false);
    expect(assessAvailability({ ...base, official: o, workSize: 'large' }).canDelegate).toBe(false);
  });

  it('blocks when a window is used up, a limit is reached or usage is not allowed', () => {
    expect(assessAvailability({ ...base, official: official(used(100)) }).level).toBe('blocked');
    expect(
      assessAvailability({
        ...base,
        official: official({ ...used(10), rateLimitReachedType: 'rate_limit_reached' }),
      }).level,
    ).toBe('blocked');
    expect(
      assessAvailability({ ...base, official: official(used(10), { ordinaryUsageAllowed: false }) }).level,
    ).toBe('blocked');
  });

  it('uses the tightest of the primary and secondary windows', () => {
    const a = assessAvailability({
      ...base,
      official: official({ primary: { usedPercent: 10 }, secondary: { usedPercent: 95 } }),
    });
    expect(a.level).toBe('low');
    expect(a.windows).toHaveLength(2);
  });

  it('reports unknown (and still allows delegation) when official limits cannot be read', () => {
    for (const o of [
      { available: false, reason: 'needs app-server' },
      { available: true, data: { rateLimits: { unavailable: 'auth required' } } },
    ] as OfficialUsage[]) {
      const a = assessAvailability({ ...base, official: o });
      expect(a.level).toBe('unknown');
      expect(a.canDelegate).toBe(true);
      expect(a.advice).toContain('RATE_LIMITED');
    }
  });

  it('warns about large work when the margin is thin', () => {
    const a = assessAvailability({ ...base, official: official(used(70)), workSize: 'large' });
    expect(a.level).toBe('ok');
    expect(a.canDelegate).toBe(true);
    expect(a.reasons.join(' ')).toContain('split');
  });
});
