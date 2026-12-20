import type { Config, ProviderId } from '../config/index.js';
import type { Logger } from '../logger/index.js';
import { HelperError } from '../utils/errors.js';
import type { CodexBinary } from './codex-binary.js';
import { resolveCodexBinary } from './codex-binary.js';
import { CodexAppServerProvider } from './codex-app-server/index.js';
import { CodexCLIProvider } from './codex-cli/index.js';
import { CodexSDKProvider } from './codex-sdk/index.js';
import type { AgentProvider } from './types.js';

export class ProviderRegistry {
  private readonly providers = new Map<ProviderId, AgentProvider>();
  readonly binary: CodexBinary;

  constructor(
    private readonly config: Config,
    private readonly log: Logger,
    extra: AgentProvider[] = [],
  ) {
    this.binary = resolveCodexBinary(config.codexPath);
    this.register(new CodexSDKProvider(this.binary));
    this.register(new CodexCLIProvider(this.binary));
    if (config.enableAppServer) this.register(new CodexAppServerProvider(this.binary, config));
    for (const p of extra) this.register(p);
  }

  register(p: AgentProvider): void {
    this.providers.set(p.id, p);
  }

  get(id: ProviderId): AgentProvider {
    const p = this.providers.get(id);
    if (!p) throw new HelperError('PROVIDER_UNAVAILABLE', `Provider "${id}" is not enabled.`);
    return p;
  }

  /** The experimental app-server provider, when enabled. */
  appServer(): CodexAppServerProvider | undefined {
    const p = this.providers.get('codex-app-server');
    return p instanceof CodexAppServerProvider ? p : undefined;
  }

  list(): AgentProvider[] {
    return [...this.providers.values()];
  }

  /** Provider requested explicitly, else the configured default. */
  select(requested?: ProviderId): AgentProvider {
    return this.get(requested ?? this.config.provider);
  }

  /**
   * Alternative used for failover. Only ever consulted when the first provider failed *before*
   * the model started acting, so a task is never executed twice.
   */
  fallbackFor(id: ProviderId): AgentProvider | undefined {
    const order: ProviderId[] = ['codex-sdk', 'codex-cli'];
    const alt = order.find((p) => p !== id && this.providers.has(p));
    return alt ? this.providers.get(alt) : undefined;
  }

  async disposeAll(): Promise<void> {
    for (const p of this.providers.values())
      await p
        .dispose?.()
        .catch((err) => this.log.warn('provider dispose failed', { id: p.id, err: String(err) }));
  }
}
