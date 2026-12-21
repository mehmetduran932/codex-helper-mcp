import type { Store } from '../database/store.js';

export interface OfficialUsage {
  available: boolean;
  reason?: string;
  source?: string;
  data?: unknown;
}

export type OfficialUsageSource = () => Promise<OfficialUsage>;

/**
 * Usage reporting. `local` is measured by this server from `turn.completed` events of the tasks it ran.
 * `official` comes only from Codex's own account endpoints (via the app-server protocol); when that is not
 * reachable we say so instead of estimating subscription limits.
 */
export class UsageService {
  constructor(
    private readonly store: Store,
    private officialSource?: OfficialUsageSource,
  ) {}

  setOfficialSource(src: OfficialUsageSource): void {
    this.officialSource = src;
  }

  local(): ReturnType<Store['usageTotals']> {
    return this.store.usageTotals();
  }

  async official(): Promise<OfficialUsage> {
    if (!this.officialSource)
      return {
        available: false,
        reason:
          'Official usage needs the Codex app-server protocol (set CODEX_HELPER_ENABLE_APP_SERVER=true).',
      };
    try {
      return await this.officialSource();
    } catch (err) {
      return { available: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
}

interface AppServerQuery {
  query<T = unknown>(method: string, params?: unknown): Promise<T>;
}

/**
 * Official usage via the app-server account endpoints (`account/rateLimits/read`, `account/usage/read`).
 * Each endpoint is reported separately so one unavailable endpoint does not hide the other.
 */
export function appServerUsageSource(provider: AppServerQuery): OfficialUsageSource {
  return async () => {
    const settle = async (method: string): Promise<{ ok: boolean; value?: unknown; error?: string }> => {
      try {
        return { ok: true, value: await provider.query(method) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    };
    const [limits, tokens] = await Promise.all([
      settle('account/rateLimits/read'),
      settle('account/usage/read'),
    ]);
    const available = limits.ok || tokens.ok;
    return {
      available,
      source: 'codex app-server (account/rateLimits/read, account/usage/read)',
      ...(available ? {} : { reason: limits.error ?? tokens.error }),
      data: {
        rateLimits: limits.ok ? limits.value : { unavailable: limits.error },
        tokenUsage: tokens.ok ? tokens.value : { unavailable: tokens.error },
      },
    };
  };
}

export type WorkSize = 'small' | 'medium' | 'large';
export type AvailabilityLevel = 'ok' | 'low' | 'blocked' | 'unknown';

export interface LimitWindow {
  name: 'primary' | 'secondary';
  usedPercent: number;
  remainingPercent: number;
  windowMinutes?: number;
  resetsAt?: string;
}

export interface Availability {
  level: AvailabilityLevel;
  /** Whether work of the asked size should be delegated to Codex right now. */
  canDelegate: boolean;
  workSize: WorkSize;
  windows: LimitWindow[];
  reasons: string[];
  advice: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function toWindow(name: LimitWindow['name'], raw: unknown): LimitWindow | undefined {
  if (!isRecord(raw) || typeof raw['usedPercent'] !== 'number') return undefined;
  const used = Math.min(100, Math.max(0, raw['usedPercent']));
  const reset = raw['resetsAt'];
  const mins = raw['windowDurationMins'];
  return {
    name,
    usedPercent: used,
    remainingPercent: 100 - used,
    ...(typeof mins === 'number' ? { windowMinutes: mins } : {}),
    // Codex reports unix seconds; tolerate milliseconds too.
    ...(typeof reset === 'number'
      ? { resetsAt: new Date(reset < 1e12 ? reset * 1000 : reset).toISOString() }
      : {}),
  };
}

/**
 * Decides whether delegating to Codex is sensible right now, so work is not started that the plan limit would cut
 * short. Pure function over what the helper knows: the scheduler cool-down (after a RATE_LIMITED error) and, when the
 * app-server is enabled, the official account limits. It never estimates limits it cannot read: `unknown` means that.
 *
 * - blocked: cool-down active, usage not allowed, a limit reached, or a window at 100%  -> delegate nothing.
 * - low: less than `lowRemainingPercent` left in some window                            -> small tasks only.
 * - ok / unknown: delegate; for large work with a thin margin a caution is added.
 */
export function assessAvailability(input: {
  official: OfficialUsage;
  cooldownMs: number;
  lowRemainingPercent: number;
  workSize?: WorkSize;
}): Availability {
  const workSize = input.workSize ?? 'medium';
  const reasons: string[] = [];
  const windows: LimitWindow[] = [];
  let blocked = false;

  if (input.cooldownMs > 0) {
    blocked = true;
    reasons.push(
      `A Codex rate limit was hit recently; the scheduler is cooling down for ${Math.ceil(input.cooldownMs / 60_000)} more minute(s).`,
    );
  }

  let official = false;
  const wrapper = isRecord(input.official.data) ? input.official.data['rateLimits'] : undefined;
  if (input.official.available && isRecord(wrapper) && !('unavailable' in wrapper)) {
    const snapshot = isRecord(wrapper['rateLimits']) ? wrapper['rateLimits'] : wrapper;
    for (const name of ['primary', 'secondary'] as const) {
      const w = toWindow(name, snapshot[name]);
      if (w) windows.push(w);
    }
    official = windows.length > 0 || 'ordinaryUsageAllowed' in wrapper;
    if (wrapper['ordinaryUsageAllowed'] === false) {
      blocked = true;
      reasons.push('Codex reports that ordinary usage is currently not allowed on this account.');
    }
    if (typeof snapshot['rateLimitReachedType'] === 'string') {
      blocked = true;
      reasons.push(`Codex reports a reached limit: ${snapshot['rateLimitReachedType']}.`);
    }
    for (const w of windows) {
      if (w.remainingPercent <= 0) {
        blocked = true;
        reasons.push(`The ${w.name} window is used up${w.resetsAt ? ` (resets ${w.resetsAt})` : ''}.`);
      }
    }
  }

  const minRemaining = windows.length ? Math.min(...windows.map((w) => w.remainingPercent)) : undefined;
  let level: AvailabilityLevel;
  if (blocked) level = 'blocked';
  else if (!official) level = 'unknown';
  else if (minRemaining !== undefined && minRemaining < input.lowRemainingPercent) level = 'low';
  else level = 'ok';

  if (level === 'low') {
    reasons.push(
      `Only ${minRemaining}% of the tightest Codex limit window is left (threshold ${input.lowRemainingPercent}%).`,
    );
  }
  if (level === 'unknown' && !blocked) {
    reasons.push(
      input.official.reason ??
        'Official limits are not readable (enable CODEX_HELPER_ENABLE_APP_SERVER=true and log in), so only the local cool-down is known.',
    );
  }
  if (
    level === 'ok' &&
    workSize === 'large' &&
    minRemaining !== undefined &&
    minRemaining < input.lowRemainingPercent * 2
  ) {
    reasons.push(
      `Large work with only ${minRemaining}% left: it may be cut short, so split it into small tasks.`,
    );
  }

  const canDelegate = level === 'blocked' ? false : level === 'low' ? workSize === 'small' : true;
  const advice =
    level === 'blocked'
      ? 'Do not delegate. Do the work yourself and tell the user Codex is out of quota until the limit resets.'
      : level === 'low'
        ? canDelegate
          ? 'Codex quota is low: delegate this small task, but do larger work yourself.'
          : 'Codex quota is low: do this work yourself, or split off only small, self-contained tasks.'
        : level === 'unknown'
          ? 'Limits unknown: delegation is allowed. If a task ends RATE_LIMITED, inspect its partial changes and finish the rest yourself.'
          : reasons.length
            ? 'Delegate in small tasks and be ready to take over.'
            : 'Delegate normally.';
  return { level, canDelegate, workSize, windows, reasons, advice };
}
