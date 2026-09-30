// Go live: enable exactly what a full restore held.
//
// The Done screen says "Stop the old instance, then press Go live": two
// instances on one bot, session or mailbox fight, and a rotating OAuth refresh
// token dies on whichever refreshes second. `backup.import.golive` enables the
// items the hold record lists (restore-hold.ts), each only if it is still in
// the state the hold left it in, so a second press, or a retry after a partial
// failure, changes nothing already live.
//
// Then, when everything was released, it removes the hold marker and starts
// what the marker kept down: every channel account (including the ones no
// config switch could hold) and the hosted apps. Installed plugins and hooks
// kept aside are put in place first; they, and internal hooks, load only at
// boot, so Go live then restarts Easy and says so (`restarting`). Hooks with
// no token (a backup without secrets) stay off, and the checklist says why:
// turning them on would stop the gateway starting.
//
// Plan: planning/backup-restore/full-export-import.md ("Arrive paused, then Go live").

import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { writeAudit } from "./audit.js";
import type { FinishChecklistItem, HeldItem, ImportGoLiveResponse } from "./full-contracts.js";
import { RestoreRequestError } from "./import-background.js";
import { getImport, updateImportStatus } from "./registry.js";
import { heldCodeStagingDir, setChannelAccountsEnabled } from "./restore-hold.js";
import {
  RESTORE_HOLD_MARKER_PATH,
  assertNoSymlinkBelow,
  resolveRestoreRoots,
  resolveUnderRoot,
  rootDir,
  type RestoreRootDirs,
} from "./restore-roots.js";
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
  /** Turns the held hook switches back on; answers the ones it turned on (`enabled` only with a hooks token). */
  enableHooks: (flags: ReadonlyArray<"enabled" | "internal.enabled">) => Promise<Array<"enabled" | "internal.enabled">>;
  /** The target's roots, where the held plugins and hooks wait and the marker lives. */
  roots: () => RestoreRootDirs;
  /** Starts every channel the marker kept down; the RPC handler passes the gateway's own. */
  startChannels: () => Promise<void>;
  /** Starts the hosted apps the marker kept down. */
  startHostedApps: () => Promise<void>;
  /** Restarts Easy so held plugins and internal hooks load. */
  requestRestart: (importId: string) => Promise<void>;
}

/** Hook switches as Go live turns them on: `hooks.enabled` only where a hooks token resolves. */
async function enableHookFlags(
  flags: ReadonlyArray<"enabled" | "internal.enabled">,
): Promise<Array<"enabled" | "internal.enabled">> {
  const { mutateConfigFile } = await import("../config/mutate.js");
  const { resolveHooksConfig } = await import("../gateway/hooks.js");
  const turnedOn: Array<"enabled" | "internal.enabled"> = [];
  await mutateConfigFile(
    (config) => {
      const hooks = (config.hooks && typeof config.hooks === "object" ? config.hooks : {}) as Record<string, unknown>;
      if (flags.includes("internal.enabled")) {
        const internal = (hooks.internal && typeof hooks.internal === "object" ? hooks.internal : {}) as Record<
          string,
          unknown
        >;
        hooks.internal = { ...internal, enabled: true };
        turnedOn.push("internal.enabled");
      }
      if (flags.includes("enabled")) {
        try {
          // Hooks without a token stop the gateway starting; they stay off.
          resolveHooksConfig({ ...config, hooks: { ...hooks, enabled: true } } as Parameters<
            typeof resolveHooksConfig
          >[0]);
          hooks.enabled = true;
          turnedOn.push("enabled");
        } catch {
          // Left off; the checklist says why.
        }
      }
      config.hooks = hooks;
    },
    { label: "backup-golive" },
  );
  return turnedOn;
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
  enableHooks: enableHookFlags,
  roots: () => resolveRestoreRoots(),
  startChannels: async () => {},
  startHostedApps: async () => {
    const { reconcileHostApps } = await import("../agents/tools/host-site.js");
    await reconcileHostApps();
  },
  requestRestart: async (importId) => {
    const { scheduleGatewaySigusr1Restart } = await import("../infra/restart.js");
    scheduleGatewaySigusr1Restart({ delayMs: 3_000, reason: `backup go live ${importId}` });
  },
};

/**
 * Puts one kept-aside plugin or hook folder in place under the config dir.
 * Already in place (a retry after a partial Go live) is done; anything else
 * already there is a failure, never overwritten.
 */
function placeHeldCode(
  importId: string,
  item: Extract<HeldItem, { kind: "installedCode" }>,
  roots: RestoreRootDirs,
): void {
  const dir = rootDir(roots.cfg, roots);
  const storeDir = item.store === "plugins" ? "extensions" : "hooks";
  const from = resolveUnderRoot(dir, `${heldCodeStagingDir(importId)}/${storeDir}/${item.name}`);
  const to = resolveUnderRoot(dir, `${storeDir}/${item.name}`);
  assertNoSymlinkBelow(dir, from);
  assertNoSymlinkBelow(dir, to);
  if (!existsSync(from)) {
    if (existsSync(to)) {
      return;
    }
    throw new Error("the kept-aside copy is missing");
  }
  if (existsSync(to)) {
    throw new Error(`${storeDir}/${item.name} already exists here`);
  }
  mkdirSync(dirname(to), { recursive: true });
  renameSync(from, to);
}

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
  // A restore that finished with steps to look at is still in place and still
  // held; Go live releases it too, or its channels would stay down for good.
  if (rec.status !== "applied" && rec.status !== "needs_attention") {
    throw new RestoreRequestError("not_restored", `the restore has not finished: ${rec.status}`);
  }
  const state = readRestoreState(rec);
  const hold = state.hold;
  if (!hold) {
    throw new RestoreRequestError("no_hold", "this import holds nothing");
  }
  if (hold.releasedAt) {
    return { enabled: [], failed: [], restarting: false };
  }
  const roots = use.roots();
  const checklistAdditions: FinishChecklistItem[] = [];
  let needsRestart = false;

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
      case "hooks":
        await attempt("hooks", async () => {
          const turnedOn = await use.enableHooks(item.flags);
          if (turnedOn.length > 0) {
            enabled.push({ kind: "hooks", flags: turnedOn });
          }
          needsRestart ||= turnedOn.includes("internal.enabled");
          if (item.flags.includes("enabled") && !turnedOn.includes("enabled")) {
            checklistAdditions.push({
              kind: "webhookUrl",
              label: "Hooks stay off until they have a token",
              link: null,
              done: false,
              detail: "The backup did not include secrets, so the hooks token did not come across.",
            });
          }
        });
        break;
      case "installedCode":
        await attempt(`${item.store} ${item.name}`, async () => {
          placeHeldCode(importId, item, roots);
          enabled.push(item);
          needsRestart = true;
        });
        break;
      case "hostedApp":
        // Started with the rest once the marker goes, below.
        enabled.push(item);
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

  // Only once everything is released does the marker go, and with it what it
  // kept down: every channel account and the hosted apps.
  let restarting = false;
  if (failures.length === 0) {
    rmSync(resolveUnderRoot(roots.state, RESTORE_HOLD_MARKER_PATH), { force: true });
    for (const dir of new Set([roots.state, roots.home])) {
      rmSync(resolveUnderRoot(dir, heldCodeStagingDir(importId)), { recursive: true, force: true });
    }
    await attempt("channels", async () => {
      await use.startChannels();
    });
    if (hold.items.some((item) => item.kind === "hostedApp")) {
      await attempt("hosted apps", async () => {
        await use.startHostedApps();
      });
    }
    if (needsRestart) {
      await attempt("restart", async () => {
        await use.requestRestart(importId);
        restarting = true;
      });
    }
  }

  const releasedAt = failures.length === 0 ? now().toISOString() : null;
  patchRestoreState(importId, (current) => ({
    ...current,
    hold: current.hold ? { ...current.hold, releasedAt } : current.hold,
    checklist: [
      ...current.checklist.map((item) => (item.kind === "goLive" ? { ...item, done: releasedAt !== null } : item)),
      ...checklistAdditions.filter(
        (addition) => !current.checklist.some((item) => item.kind === addition.kind && item.label === addition.label),
      ),
    ],
  }));
  if (failures.length > 0) {
    updateImportStatus(importId, rec.status, { error: `Go live could not enable everything: ${failures.join("; ")}` });
  } else if (rec.error && rec.status === "applied") {
    updateImportStatus(importId, "applied", { error: null });
  }
  writeAudit(actor, "import.golive", importId, { enabled: enabled.length, failed: failures.length, restarting });
  return { enabled, failed: failures, restarting };
}
