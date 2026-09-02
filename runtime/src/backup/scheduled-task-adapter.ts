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
  restorePortable(
    job: PortableScheduledTask,
    options: { overwrite: boolean },
  ): Promise<PortableScheduledTask>;
  remove(id: string): Promise<{ removed?: boolean }>;
}
/**
 * The host's scheduled-task adapter is ONE box per process.
 *
 * An RPC handler installs it from its call context, and the packer and applier
 * read it. The plugin registers those handlers through
 * `easy/plugin-sdk/easy-backup`, so handler and reader can land in different
 * module graphs: split, the reader would find no adapter and a scheduled-task
 * export would refuse with "unavailable" while the boot log said the host had
 * wired one.
 */
interface ScheduledTaskAdapterSlot {
  adapter: ScheduledTaskAdapter | null;
}

const ADAPTER_SLOT = Symbol.for("easy.backup.scheduled-task-adapter");

function adapterState(): ScheduledTaskAdapterSlot {
  return resolveGlobalSingleton<ScheduledTaskAdapterSlot>(ADAPTER_SLOT, () => ({
    adapter: null,
  }));
}

export function configureScheduledTaskAdapter(next: ScheduledTaskAdapter | null): void {
  adapterState().adapter = next;
}

export function getScheduledTaskAdapter(): ScheduledTaskAdapter {
  const { adapter } = adapterState();
  if (!adapter) throw new Error("scheduled-task backup adapter is unavailable");
  return adapter;
}
