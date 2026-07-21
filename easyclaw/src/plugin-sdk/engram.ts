import { EngramAdapterUnavailableError, getEngramCoreBridge } from "../engram/adapter-registry.js";
import type {
  EngramCoordinatorSnapshot,
  EngramLaunchRequest,
  EngramLegacyMemorySpace,
  EngramMemoryCoordinatorState,
  EngramMemorySettings,
  EngramPendingWork,
  EngramQueueItem,
  EngramRuntimeAdapter,
} from "../engram/types.js";
export type { EngramAdapterUnavailableCode } from "../engram/adapter-registry.js";

export type {
  EngramCoordinatorSnapshot,
  EngramLaunchRequest,
  EngramLegacyMemorySpace,
  EngramMemoryCoordinatorState,
  EngramMemorySettings,
  EngramPendingWork,
  EngramRuntimeAdapter,
};
export { EngramAdapterUnavailableError };

export type EngramCallerContext = {
  agentId?: string;
  sessionKey?: string;
};

export type EngramActiveTarget = {
  slug: string;
  sessionKey: string;
};

export type EngramSleepCompletionInput = {
  caller: EngramCallerContext;
  summary?: Record<string, unknown>;
  /** End the run as failed and apply the coordinator's fault policy. */
  error?: string;
};

export type EngramSleepCompletionResult = {
  slug: string;
  status: "completed" | "partial" | "faulted" | "rejected";
  pendingBefore: number;
  pendingAfter: number | null;
  message: string;
};

export type EngramSleepCheckpointInput = {
  caller: EngramCallerContext;
  message?: string;
};

export type EngramSleepCheckpointResult = {
  slug: string;
  status: "recorded";
  checkpointedAt: number;
  nextHealthCheckAt: number;
};

export type EngramSleepTriggerInput = {
  slug: string;
};

export type EngramSleepTriggerResult = {
  queueId: string;
  slug: string;
  status: EngramQueueItem["status"];
  queuedAt: number;
  sessionKey: string | null;
};

export type EngramMemorySettingsPatch = Partial<
  Pick<EngramMemorySettings, "sleepEnabled" | "thresholdFiles" | "thresholdMinutes">
>;

export type EngramCoordinatorStatusInput = {
  memoryLimit?: number;
  memoryOffset?: number;
};

export type EngramFaultNotice = Parameters<NonNullable<EngramRuntimeAdapter["notifyFault"]>>[0];

export type EngramCoreBridge = {
  getEngramCoordinatorStatus: (
    input?: EngramCoordinatorStatusInput,
  ) => EngramCoordinatorSnapshot | Promise<EngramCoordinatorSnapshot>;
  getActiveTarget: (
    caller: EngramCallerContext,
  ) => EngramActiveTarget | null | Promise<EngramActiveTarget | null>;
  completeSleep: (input: EngramSleepCompletionInput) => Promise<EngramSleepCompletionResult>;
  checkpointEngramSleep: (
    input: EngramSleepCheckpointInput,
  ) => EngramSleepCheckpointResult | Promise<EngramSleepCheckpointResult>;
  triggerEngramSleep: (
    input: EngramSleepTriggerInput,
  ) => EngramSleepTriggerResult | Promise<EngramSleepTriggerResult>;
  getEngramMemoryStates: (
    slugs: readonly string[],
  ) => EngramMemoryCoordinatorState[] | Promise<EngramMemoryCoordinatorState[]>;
  getEngramMemorySettings: (
    slug: string,
  ) => EngramMemorySettings | null | Promise<EngramMemorySettings | null>;
  updateEngramMemorySettings: (
    slug: string,
    patch: EngramMemorySettingsPatch,
  ) => EngramMemorySettings | Promise<EngramMemorySettings>;
};

export async function getEngramCoordinatorStatus(
  input: EngramCoordinatorStatusInput = {},
): Promise<EngramCoordinatorSnapshot> {
  return await getEngramCoreBridge().getEngramCoordinatorStatus(input);
}

export async function getActiveEngramTarget(
  caller: EngramCallerContext,
): Promise<EngramActiveTarget | null> {
  return await getEngramCoreBridge().getActiveTarget(caller);
}

export async function getEngramMemorySettings(slug: string): Promise<EngramMemorySettings | null> {
  return await getEngramCoreBridge().getEngramMemorySettings(slug);
}

export async function getEngramMemoryStates(
  slugs: readonly string[],
): Promise<EngramMemoryCoordinatorState[]> {
  return await getEngramCoreBridge().getEngramMemoryStates(slugs);
}
