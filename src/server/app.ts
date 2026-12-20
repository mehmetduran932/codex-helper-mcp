import { join } from 'node:path';
import type { Config } from '../config/index.js';
import { openDatabase } from '../database/index.js';
import { Store } from '../database/store.js';
import { createLogger, type Logger } from '../logger/index.js';
import { TaskService } from '../orchestration/task-service.js';
import { ReviewLoopService } from '../orchestration/review-loop.js';
import { WorkspaceService } from '../workspace/index.js';
import { ProviderRegistry } from '../providers/registry.js';
import type { AgentProvider } from '../providers/types.js';
import { appServerUsageSource, UsageService } from '../providers/usage.js';
import type { ToolContext } from '../tools/define.js';

export interface App {
  ctx: ToolContext;
  close(): Promise<void>;
}

export interface AppOptions {
  logger?: Logger;
  /** Extra providers (used by tests to inject a mock). */
  extraProviders?: AgentProvider[];
  dbFile?: string;
}

/** Wires configuration, persistence, providers and the scheduler together. */
export function createApp(config: Config, opts: AppOptions = {}): App {
  const log =
    opts.logger ??
    createLogger({
      level: config.logLevel,
      dir: config.logLevel === 'silent' ? undefined : join(config.dataDir, 'logs'),
    });
  const db = openDatabase(opts.dbFile ?? join(config.dataDir, 'helper.db'));
  const store = new Store(db, { storePrompts: config.storePrompts });
  const providers = new ProviderRegistry(config, log, opts.extraProviders);
  const workspace = new WorkspaceService(config, log, store);
  const tasks = new TaskService(config, log, store, providers, workspace);
  const reviewLoop = new ReviewLoopService(config, log, store, tasks, workspace);
  const usage = new UsageService(store);
  const appServer = providers.appServer();
  if (appServer) usage.setOfficialSource(appServerUsageSource(appServer));
  const recovered = tasks.start();
  if (recovered.interrupted.length || recovered.requeued.length) log.info('recovered state', recovered);
  const ctx: ToolContext = {
    config,
    log,
    store,
    providers,
    tasks,
    workspace,
    reviewLoop,
    usage,
    startedAt: Date.now(),
    scheduler: () => tasks.scheduler,
  };
  return {
    ctx,
    async close() {
      await tasks.stop();
      await providers.disposeAll();
      db.close();
    },
  };
}
