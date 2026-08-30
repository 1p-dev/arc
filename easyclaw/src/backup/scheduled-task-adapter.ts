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
let adapter: ScheduledTaskAdapter | null = null;

export function configureScheduledTaskAdapter(next: ScheduledTaskAdapter | null): void {
  adapter = next;
}

export function getScheduledTaskAdapter(): ScheduledTaskAdapter {
  if (!adapter) throw new Error("scheduled-task backup adapter is unavailable");
  return adapter;
}
