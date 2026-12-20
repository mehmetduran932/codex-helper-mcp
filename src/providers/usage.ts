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
