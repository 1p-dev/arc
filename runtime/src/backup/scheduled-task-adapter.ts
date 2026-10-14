import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type PortableScheduledTask = Record<string, unknown> & {
  id: string;
  name?: string;
  agentId?: string;
  enabled?: boolean;
  state?: Record<string, unknown>;
};

export interface ScheduledTaskAdapter {
  list(options?: { includeDisabled?: boolean }): Promise<PortableScheduledTask[]>;
  getJob(id: string): PortableScheduledTask | undefined;
  restorePortable(job: PortableScheduledTask, options: { overwrite: boolean }): Promise<PortableScheduledTask>;
  remove(id: string): Promise<{ removed?: boolean }>;
}
/**
 * The host's scheduled-task adapter is ONE box per process.
 *
 * The gateway installs it when it builds its cron service
 * (`installBackupAdapters`), and the packer, applier and fresh check read it. The plugin registers those handlers through
 * `player-one/plugin-sdk/player-one-backup`, so handler and reader can land in different
 * module graphs: split, the reader would find no adapter and a scheduled-task
 * export would refuse with "unavailable" while the boot log said the host had
 * wired one.
 */
interface ScheduledTaskAdapterSlot {
  adapter: ScheduledTaskAdapter | null;
}

const ADAPTER_SLOT = Symbol.for("player-one.backup.scheduled-task-adapter");

function adapterState(): ScheduledTaskAdapterSlot {
  return resolveGlobalSingleton<ScheduledTaskAdapterSlot>(ADAPTER_SLOT, () => ({
    adapter: null,
  }));
}

export function configureScheduledTaskAdapter(next: ScheduledTaskAdapter | null): void {
  adapterState().adapter = next;
}

/**
 * Installs every adapter the backup domain reads from its host, once, where
 * the host builds them: the gateway's cron service (`buildGatewayCronService`,
 * at boot and again when a config reload rebuilds it). Every backup, import
 * and move path, a handler or work in the background, then finds them,
 * whatever ran first. They used to be installed by the export and paging
 * handlers from their call's context, so after a restart an import's status
 * and a pull's fresh check failed until some export call had run.
 */
export function installBackupAdapters(host: { scheduledTasks: ScheduledTaskAdapter }): void {
  configureScheduledTaskAdapter(host.scheduledTasks);
}

export function getScheduledTaskAdapter(): ScheduledTaskAdapter {
  const { adapter } = adapterState();
  if (!adapter) {
    throw new Error("scheduled-task backup adapter is unavailable");
  }
  return adapter;
}
