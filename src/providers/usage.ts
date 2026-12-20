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
