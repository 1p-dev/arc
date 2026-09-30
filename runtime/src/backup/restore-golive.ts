// Go live: enable exactly what a full restore held.
//
// The Done screen says "Stop the old instance, then press Go live": two
// instances on one bot, session or mailbox fight, and a rotating OAuth refresh
// token dies on whichever refreshes second. `backup.import.golive` enables the
// items the hold record lists (restore-hold.ts), each only if it is still in
// the state the hold left it in, so a second press, or a retry after a partial
// failure, changes nothing already live.
//
// Plan: planning/backup-restore/full-export-import.md ("Arrive paused, then Go live").

import { writeAudit } from "./audit.js";
import type { HeldItem, ImportGoLiveResponse } from "./full-contracts.js";
import { RestoreRequestError } from "./import-background.js";
import { getImport, updateImportStatus } from "./registry.js";
import { setChannelAccountsEnabled } from "./restore-hold.js";
import { patchRestoreState, readRestoreState } from "./restore-state.js";
import { getScheduledTaskAdapter, type ScheduledTaskAdapter } from "./scheduled-task-adapter.js";

/** How Go live reaches each kind of held item; every one has a live default, and tests pass their own. */
export interface GoLiveDeps {
  enableChannelAccounts: (accounts: Array<{ channel: string; accountId: string }>) => Promise<void>;
  scheduledTasks: () => ScheduledTaskAdapter;
  /** Enables the listed subscriptions of a flow that are still disabled; returns the ids it enabled. */
  enableFlowTriggers: (flowId: string, subscriptionIds: readonly string[]) => Promise<string[]>;
  enableWebhook: (id: string) => Promise<boolean>;
  releasePhoneLines: (lineIds: readonly string[]) => Promise<string[]>;
}

const liveDeps: GoLiveDeps = {
  enableChannelAccounts: async (accounts) => {
    const { mutateConfigFile } = await import("../config/mutate.js");
    await mutateConfigFile(
      (config) => {
        setChannelAccountsEnabled(config, accounts, true);
      },
      { label: "backup-golive" },
    );
  },
  scheduledTasks: () => getScheduledTaskAdapter(),
  enableFlowTriggers: async (flowId, subscriptionIds) => {
    const { splitFlowId } = await import("./pack.js");
    const { getAllFlowTriggerSubscriptions } = await import("../flowdown/list.js");
    const { setFlowTriggerState } = await import("../flowdown/store/trigger-registry.js");
    const wanted = new Set(subscriptionIds);
    const enabled: string[] = [];
    const { workspaceId } = splitFlowId(flowId);
    for (const subscription of await getAllFlowTriggerSubscriptions({ workspaceId })) {
      if (wanted.has(subscription.id) && subscription.state === "disabled") {
        setFlowTriggerState({ subscription, state: "active" });
        enabled.push(subscription.id);
      }
    }
    return enabled;
  },
  enableWebhook: async (id) => {
    const { getEndpointById, setEndpointEnabled } = await import("../infra/webhook-endpoints.js");
    const endpoint = getEndpointById(id);
    if (!endpoint || endpoint.enabled || endpoint.revokedAt) {
      return false;
    }
    return setEndpointEnabled(id, true);
  },
  releasePhoneLines: async (lineIds) => {
    const { releasePhoneLineHolds } = await import("../voice/telephony/line-store.js");
    return releasePhoneLineHolds(lineIds);
  },
};

/** `backup.import.golive`: enables the held items of a restored import. */
export async function goLive(
  importId: string,
  actor: string,
  deps: Partial<GoLiveDeps> = {},
  now: () => Date = () => new Date(),
): Promise<ImportGoLiveResponse> {
  const use = { ...liveDeps, ...deps };
  const rec = getImport(importId);
  if (!rec) {
    throw new RestoreRequestError("not_found", "import not found");
  }
  if (rec.status !== "applied") {
    throw new RestoreRequestError("not_restored", `the restore has not finished: ${rec.status}`);
  }
  const state = readRestoreState(rec);
  const hold = state.hold;
  if (!hold) {
    throw new RestoreRequestError("no_hold", "this import holds nothing");
  }
  if (hold.releasedAt) {
    return { enabled: [] };
  }

  const enabled: HeldItem[] = [];
  const failures: string[] = [];
  const attempt = async (label: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const channelAccounts = hold.items.filter(
    (item): item is Extract<HeldItem, { kind: "channelAccount" }> => item.kind === "channelAccount",
  );
  if (channelAccounts.length > 0) {
    await attempt("channels", async () => {
      await use.enableChannelAccounts(channelAccounts.map(({ channel, accountId }) => ({ channel, accountId })));
      enabled.push(...channelAccounts);
    });
  }

  for (const item of hold.items) {
    switch (item.kind) {
      case "channelAccount":
        break;
      case "scheduledTask":
        await attempt(`scheduled task ${item.id}`, async () => {
          const adapter = use.scheduledTasks();
          const job = adapter.getJob(item.id);
          if (job && job.enabled === false) {
            await adapter.restorePortable({ ...job, enabled: true }, { overwrite: true });
            enabled.push(item);
          }
        });
        break;
      case "flowTrigger":
        await attempt(`flow ${item.flowId}`, async () => {
          const ids = await use.enableFlowTriggers(item.flowId, item.subscriptionIds);
          if (ids.length > 0) {
            enabled.push({ kind: "flowTrigger", flowId: item.flowId, subscriptionIds: ids });
          }
        });
        break;
      case "webhook":
        await attempt(`webhook ${item.id}`, async () => {
          if (await use.enableWebhook(item.id)) {
            enabled.push(item);
          }
        });
        break;
      case "phoneLine":
        break;
    }
  }

  const lines = hold.items.filter(
    (item): item is Extract<HeldItem, { kind: "phoneLine" }> => item.kind === "phoneLine",
  );
  if (lines.length > 0) {
    await attempt("phone lines", async () => {
      const released = new Set(await use.releasePhoneLines(lines.map((line) => line.id)));
      enabled.push(...lines.filter((line) => released.has(line.id)));
    });
  }

  const releasedAt = failures.length === 0 ? now().toISOString() : null;
  patchRestoreState(importId, (current) => ({
    ...current,
    hold: current.hold ? { ...current.hold, releasedAt } : current.hold,
    checklist: current.checklist.map((item) =>
      item.kind === "goLive" ? { ...item, done: releasedAt !== null } : item,
    ),
  }));
  if (failures.length > 0) {
    updateImportStatus(importId, "applied", { error: `Go live could not enable everything: ${failures.join("; ")}` });
  } else if (rec.error) {
    updateImportStatus(importId, "applied", { error: null });
  }
  writeAudit(actor, "import.golive", importId, { enabled: enabled.length, failed: failures.length });
  return { enabled };
}
