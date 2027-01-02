// Go live: enable exactly what a full restore held.
//
// The Done screen says to stop the old Arc before Go live: two
// instances on one bot, session or mailbox fight, and a rotating OAuth refresh
// token dies on whichever refreshes second. `backup.import.golive` enables the
// items the hold record lists (restore-hold.ts), each only if it is still in
// the state the hold left it in, so a second press changes nothing.
//
// Then it removes the hold marker and starts what the marker kept down: every
// channel account (including the ones no config switch could hold) and the
// hosted apps; secret providers that run a program may run again. It always
// does, and lists whatever could not be switched on (`failed`): a hold that
// only a full success released would stay down for good behind one item that
// keeps failing. Installed plugins and hooks kept aside are put in place
// first, each beside what is already installed; one whose folder is already
// taken here is listed and left out, never overwritten. They, internal hooks
// and secret providers take effect only at start, so Go live then restarts
// Player One and says so (`restarting`). Hooks with no token (a backup without
// secrets) stay off, and the checklist says why: turning them on would stop
// the gateway starting.
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Arrive paused, then Go live").

import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { FlowTriggerRuntimeState, FlowTriggerSubscription } from "../flowdown/store/trigger-registry.js";
import { writeAudit } from "./audit.js";
import type { FinishChecklistItem, HeldItem, ImportGoLiveResponse } from "./full-contracts.js";
import { RestoreRequestError } from "./import-background.js";
import { cleanBackupName, quoteBackupName, scrubBackupStatusText } from "./progress.js";
import { getImport, updateImportStatus } from "./registry.js";
import {
  WORKSPACE_PLUGINS_DIR,
  heldCodeStagingDir,
  heldWorkspacePluginDir,
  isSafeSegment,
  setChannelAccountsEnabled,
} from "./restore-hold.js";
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
  /** Restarts Player One so held plugins and internal hooks load. */
  requestRestart: (importId: string) => Promise<void>;
  /** Makes a held A2A grant active again, if it is still pending; true when it is active. */
  enableA2aGrant: (grantId: string) => Promise<boolean>;
  /** A restored Workspace's folder, where its own plugins go back; null when the Workspace is gone. */
  workspaceDir: (workspaceId: string) => Promise<string | null>;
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

export async function enableHeldFlowTriggers(
  flowId: string,
  subscriptionIds: readonly string[],
  overrides: {
    getAllFlowTriggerSubscriptions?: (filter?: { workspaceId?: string }) => Promise<FlowTriggerSubscription[]>;
    assertFlowTriggerConnectionsApproved?: (params: {
      workspaceId: string;
      flowName: string;
      state: string;
    }) => Promise<void>;
    setFlowTriggerState?: (params: {
      subscription: FlowTriggerSubscription;
      state: FlowTriggerRuntimeState;
    }) => FlowTriggerSubscription;
  } = {},
): Promise<string[]> {
  const { splitFlowId } = await import("./pack.js");
  const getSubscriptions =
    overrides.getAllFlowTriggerSubscriptions ?? (await import("../flowdown/list.js")).getAllFlowTriggerSubscriptions;
  const assertConnectionsApproved =
    overrides.assertFlowTriggerConnectionsApproved ??
    (await import("../flowdown/runtime/flow-connection-facts.js")).assertFlowTriggerConnectionsApproved;
  const setTriggerState =
    overrides.setFlowTriggerState ?? (await import("../flowdown/store/trigger-registry.js")).setFlowTriggerState;
  const wanted = new Set(subscriptionIds);
  const enabled: string[] = [];
  const { workspaceId, flowName: defaultFlowName } = splitFlowId(flowId);
  const toEnable = (await getSubscriptions({ workspaceId })).filter(
    (subscription) => wanted.has(subscription.id) && subscription.state === "disabled",
  );
  if (toEnable.length === 0) {
    return enabled;
  }
  const checkedFlows = new Set<string>();
  for (const subscription of toEnable) {
    const targetWorkspaceId = subscription.workspaceId || workspaceId;
    const targetFlowName = subscription.flowName || defaultFlowName;
    const flowKey = `${targetWorkspaceId}\0${targetFlowName}`;
    if (checkedFlows.has(flowKey)) {
      continue;
    }
    checkedFlows.add(flowKey);
    await assertConnectionsApproved({
      workspaceId: targetWorkspaceId,
      flowName: targetFlowName,
      state: "active",
    });
  }
  for (const subscription of toEnable) {
    setTriggerState({ subscription, state: "active" });
    enabled.push(subscription.id);
  }
  return enabled;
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
  enableFlowTriggers: (flowId, subscriptionIds) => enableHeldFlowTriggers(flowId, subscriptionIds),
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
  enableA2aGrant: async (grantId) => {
    const { activateA2aGrant } = await import("../a2a/store/grants.js");
    return (await activateA2aGrant(grantId)) !== null;
  },
  workspaceDir: async (workspaceId) => {
    const { getOrchestrationDb } = await import("../player-one-db/orchestration-store.js");
    const row = getOrchestrationDb().prepare("SELECT localPath FROM workspaces WHERE id = ?").get(workspaceId) as
      | { localPath: string | null }
      | undefined;
    return typeof row?.localPath === "string" && row.localPath ? row.localPath : null;
  },
};

/** Moves a kept-aside folder into place; across two mounts (a Workspace outside the config home) it is copied. */
function moveIntoPlace(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
      throw error;
    }
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Puts one kept-aside plugin or hook folder in place: an installed one under
 * the config dir, merged into the `extensions/` or `hooks/` folder already
 * there; a Workspace's own plugin under that Workspace's plugin folder. A
 * plugin or hook of the same name already installed here is never
 * overwritten: that one is refused, and the others still go in.
 */
async function placeHeldCode(
  importId: string,
  item: Extract<HeldItem, { kind: "installedCode" }>,
  roots: RestoreRootDirs,
  workspaceDir: GoLiveDeps["workspaceDir"],
): Promise<void> {
  let from: string;
  let to: string;
  let label: string;
  if (item.workspaceId !== undefined) {
    if (!isSafeSegment(item.name)) {
      throw new Error(`unsafe plugin name ${quoteBackupName(item.name)}`);
    }
    from = resolveUnderRoot(roots.home, heldWorkspacePluginDir(importId, item.workspaceId, item.name));
    assertNoSymlinkBelow(roots.home, from);
    const dir = await workspaceDir(item.workspaceId);
    if (!dir) {
      throw new Error(`the Workspace ${quoteBackupName(item.workspaceId)} is gone`);
    }
    to = resolveUnderRoot(dir, `${WORKSPACE_PLUGINS_DIR}/${item.name}`);
    assertNoSymlinkBelow(dir, to);
    label = `${WORKSPACE_PLUGINS_DIR}/${item.name}`;
  } else {
    const dir = rootDir(roots.cfg, roots);
    const storeDir = item.store === "plugins" ? "extensions" : "hooks";
    from = resolveUnderRoot(dir, `${heldCodeStagingDir(importId)}/${storeDir}/${item.name}`);
    to = resolveUnderRoot(dir, `${storeDir}/${item.name}`);
    assertNoSymlinkBelow(dir, from);
    assertNoSymlinkBelow(dir, to);
    label = `${storeDir}/${item.name}`;
  }
  if (!existsSync(from)) {
    throw new Error("the kept-aside copy is missing");
  }
  if (existsSync(to)) {
    throw new Error(`${quoteBackupName(label)} already exists here, so the restored one was left out`);
  }
  moveIntoPlace(from, to);
}

/** True when the hold marker names another import, whose hold Go live here must leave in place. */
function markerNamesAnotherImport(markerPath: string, importId: string): boolean {
  try {
    const owner = (JSON.parse(readFileSync(markerPath, "utf-8")) as { importId?: unknown } | null)?.importId;
    return typeof owner === "string" && owner !== importId;
  } catch {
    return false;
  }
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
      const reason = scrubBackupStatusText(error instanceof Error ? error.message : String(error))
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
        .replace(/\s+/gu, " ")
        .trim();
      failures.push(`${label}: ${reason}`);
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

  const failureTargetName = (name: string | undefined, fallbackId: string): string => {
    const fromName = name ? cleanBackupName(name) : "";
    return fromName ? `\u201C${fromName}\u201D` : quoteBackupName(fallbackId);
  };

  for (const item of hold.items) {
    switch (item.kind) {
      case "channelAccount":
        break;
      case "scheduledTask":
        await attempt(`scheduled task ${failureTargetName(item.name, item.id)}`, async () => {
          const adapter = use.scheduledTasks();
          const job = adapter.getJob(item.id);
          if (job && job.enabled === false) {
            await adapter.restorePortable({ ...job, enabled: true }, { overwrite: true });
            enabled.push(item);
          }
        });
        break;
      case "flowTrigger":
        await attempt(`flow ${failureTargetName(item.name, item.flowId)}`, async () => {
          const ids = await use.enableFlowTriggers(item.flowId, item.subscriptionIds);
          if (ids.length > 0) {
            enabled.push({
              kind: "flowTrigger",
              flowId: item.flowId,
              ...(item.name ? { name: item.name } : {}),
              subscriptionIds: ids,
            });
          }
        });
        break;
      case "webhook":
        await attempt(`webhook ${failureTargetName(item.name, item.id)}`, async () => {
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
        await attempt(
          `${item.store === "plugins" ? "plugin" : "hook"} ${failureTargetName(item.name, item.name)}`,
          async () => {
            await placeHeldCode(importId, item, roots, use.workspaceDir);
            enabled.push(item);
            needsRestart = true;
          },
        );
        break;
      case "hostedApp":
        // Started with the rest once the marker goes, below.
        enabled.push(item);
        break;
      case "secretProvider":
        // Runs again once the marker goes; the settings that use it resolve at start.
        enabled.push(item);
        needsRestart = true;
        break;
      case "a2aGrant":
        await attempt(`A2A pairing ${failureTargetName(undefined, item.grantId)}`, async () => {
          if (await use.enableA2aGrant(item.grantId)) {
            enabled.push(item);
          }
        });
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

  // The marker goes whatever failed, and with it what it kept down: every
  // channel account, the hosted apps and the secret providers. What could not
  // be switched on is listed; the kept-aside copies nobody could place go too.
  const markerPath = resolveUnderRoot(roots.state, RESTORE_HOLD_MARKER_PATH);
  if (!markerNamesAnotherImport(markerPath, importId)) {
    rmSync(markerPath, { force: true });
  }
  for (const dir of new Set([roots.state, roots.home])) {
    await attempt("tidying up", async () => {
      rmSync(resolveUnderRoot(dir, heldCodeStagingDir(importId)), { recursive: true, force: true });
    });
  }
  await attempt("channels", async () => {
    await use.startChannels();
  });
  if (hold.items.some((item) => item.kind === "hostedApp")) {
    await attempt("hosted apps", async () => {
      await use.startHostedApps();
    });
  }
  let restarting = false;
  if (needsRestart) {
    await attempt("restart", async () => {
      await use.requestRestart(importId);
      restarting = true;
    });
  }

  const releasedAt = now().toISOString();
  patchRestoreState(importId, (current) => ({
    ...current,
    hold: current.hold
      ? {
          ...current.hold,
          releasedAt,
          ...(failures.length > 0 ? { failed: failures } : {}),
        }
      : current.hold,
    checklist: [
      ...current.checklist.map((item) => (item.kind === "goLive" ? { ...item, done: true } : item)),
      ...checklistAdditions.filter(
        (addition) => !current.checklist.some((item) => item.kind === addition.kind && item.label === addition.label),
      ),
    ],
  }));
  if (failures.length > 0) {
    updateImportStatus(importId, rec.status, {
      error: `Go live could not switch on everything: ${failures.join("; ")}`,
    });
  } else if (rec.error && rec.status === "applied") {
    updateImportStatus(importId, "applied", { error: null });
  }
  writeAudit(actor, "import.golive", importId, { enabled: enabled.length, failed: failures.length, restarting });
  return { enabled, failed: failures, restarting };
}
