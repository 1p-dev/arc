import type { MessageOrigin } from "../sessions/message-origin.js";
import type { SettingsRefusalRetry } from "./owner-notice.js";
import * as ops from "./service/ops.js";
import { readSettingsRefusalRetry } from "./service/settings-refusal-retry.js";
import { type CronServiceDeps, createCronServiceState } from "./service/state.js";
import type { CronJob, CronJobCreate, CronJobPatch } from "./types.js";

export type { CronEvent, CronServiceDeps } from "./service/state.js";

export class CronService {
  private readonly state;
  constructor(deps: CronServiceDeps) {
    this.state = createCronServiceState(deps);
  }

  async start(opts?: ops.CronStartOptions) {
    await ops.start(this.state, opts);
  }

  stop() {
    ops.stop(this.state);
  }

  async status() {
    return await ops.status(this.state);
  }

  async list(opts?: { includeDisabled?: boolean }) {
    return await ops.list(this.state, opts);
  }

  async listPage(opts?: ops.CronListPageOptions) {
    return await ops.listPage(this.state, opts);
  }

  async add(input: CronJobCreate) {
    return await ops.add(this.state, input);
  }

  async restorePortable(input: CronJob, opts: { overwrite: boolean }) {
    return await ops.restorePortable(this.state, input, opts);
  }

  async update(id: string, patch: CronJobPatch) {
    return await ops.update(this.state, id, patch);
  }

  async remove(id: string) {
    return await ops.remove(this.state, id);
  }

  async attempt(id: string, opts?: { max?: number }) {
    return await ops.attempt(this.state, id, opts);
  }

  async resetAttempts(id: string) {
    return await ops.resetAttempts(this.state, id);
  }

  async run(id: string, mode?: "due" | "force") {
    return await ops.run(this.state, id, mode);
  }

  async enqueueRun(id: string, mode?: "due" | "force") {
    return await ops.enqueueRun(this.state, id, mode);
  }

  /** What Arc does next about a job refused for unreadable settings since `sinceMs`; null when that is over. */
  async readSettingsRefusalRetry(id: string, sinceMs: number): Promise<SettingsRefusalRetry | null> {
    return await readSettingsRefusalRetry(this.state, id, sinceMs);
  }

  getJob(id: string): CronJob | undefined {
    return this.state.store?.jobs.find((job) => job.id === id);
  }

  /**
   * Whether the persisted store has been read into memory.
   *
   * `getJob` returns undefined both for a job that does not exist and for a
   * service that has not loaded yet, and a caller deciding whether a scheduled
   * task is gone must not treat the second as proof of the first.
   */
  hasLoadedStore(): boolean {
    return this.state.store !== null;
  }

  wake(opts: { mode: "now" | "next-sentry"; text: string; origin?: MessageOrigin }) {
    return ops.wakeNow(this.state, opts);
  }
}
