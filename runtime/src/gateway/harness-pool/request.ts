/**
 * The operator said Allow on a `harness-pool` card (canon `permission-requests-harness-pool.ts`): the account goes into
 * the harness's list where the card said, as the Admin Harnesses page adds it, with the card as their yes. Asked again
 * at Allow: an account that is gone, or that bills another way than the card said, changes nothing, and the card says
 * why.
 */

import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool } from "../../agents/routing/pools-store.js";
import { phraseCanBill } from "../../canon/billing-phrase.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { HarnessOrderRequestChange } from "../../canon/permission-requests-harness-order.js";
import {
  HARNESS_DEFAULT_MACHINE_REMOVED_REASON,
  type HarnessBindingRequestChange,
  type HarnessPoolRequestChange,
} from "../../canon/permission-requests-harness-pool.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { PermissionRequestStaleError, type PermissionRequestApplied } from "../../permission-requests/registry.js";
import { defaultHarnessPoolEditDeps, editHarnessPool, type HarnessPoolEditDeps } from "./edits.js";
import { HARNESS_POOL_OTHER_PROJECT_CODE } from "./other-pools.js";
import { writeHarnessBinding, type HarnessBoundPoolDeps } from "./pool-binding.js";

const log = createSubsystemLogger("gateway/harness-pool");

export function applyHarnessPoolRequest(change: HarnessPoolRequestChange, deps?: HarnessPoolEditDeps): void {
  const isOtherProject = Boolean(change.otherProject || change.code === HARNESS_POOL_OTHER_PROJECT_CODE);
  const outcome = editHarnessPool({
    harness: change.harness,
    edit: {
      action: "add",
      profileId: change.profileId,
      ...(change.position !== undefined ? { position: change.position } : {}),
    },
    // The card's account as it was shown: billing another way, holding another key, or belonging to another project
    // than shown on the card is asked again.
    yes: {
      via: "card",
      phrase: change.phrase,
      ...(phraseCanBill(change.phrase) || change.fingerprint !== undefined ? { fingerprint: change.fingerprint } : {}),
      ...(isOtherProject
        ? {
            confirmOtherProject: true,
            ...(change.otherProject ? { otherProject: change.otherProject } : {}),
            // Pool ids as the card was raised: Allowed after the harness was bound elsewhere, or after the account moved
            // to another pool, is asked again (cards raised before they were recorded compare by project name only).
            ...(change.otherPoolIds ? { otherPoolIds: change.otherPoolIds } : {}),
            ...(change.harnessPoolId ? { harnessPoolId: change.harnessPoolId } : {}),
          }
        : {}),
    },
    deps: deps ?? defaultHarnessPoolEditDeps(loadConfig()),
  });
  if (!outcome.ok) {
    throw new Error(
      outcome.code === "unknown_account"
        ? `Nothing was changed: the account ${change.label} is no longer connected.`
        : outcome.code === "changed"
          ? `Nothing was changed: ${change.label} bills another way, holds another key, or belongs to another project since this was asked. Ask again.`
          : `Nothing was changed: ${outcome.message}`,
    );
  }
  log.info(
    `evt=harness-pool-edited harness=${change.harness} action=add profile=${change.profileId} by=card${change.otherProject ? ` otherProject=${JSON.stringify(change.otherProject)}` : ""}`,
  );
}

/** Why a harness order's card no longer matches the harness's list, or undefined when it does. */
export function checkHarnessOrderRequest(
  change: HarnessOrderRequestChange,
  deps: HarnessPoolEditDeps = defaultHarnessPoolEditDeps(loadConfig()),
): string | undefined {
  if (deps.read(change.harness)?.poolId) {
    return `${change.harnessLabel} takes its accounts from an account pool now, so its own list decides nothing`;
  }
  // An order that names nobody gives the list as it reads now, and here nothing is ever written.
  const now = editHarnessPool({
    harness: change.harness,
    edit: { action: "order", order: [] },
    deps: { ...deps, write: () => {} },
  });
  const phrases = new Map(change.accounts.map((account) => [account.profileId, account.phrase]));
  return now.ok &&
    now.list.length === change.before.length &&
    now.list.every(
      (account, index) =>
        account.profileId === change.before[index] && account.phrase === phrases.get(account.profileId),
    )
    ? undefined
    : `${change.harnessLabel}'s accounts, or how one of them bills, changed since this was asked. Ask again`;
}

/** The operator said Allow on a harness order's card: exactly the order it carries, or nothing when the list changed. */
export function applyHarnessOrderRequest(
  change: HarnessOrderRequestChange,
  deps: HarnessPoolEditDeps = defaultHarnessPoolEditDeps(loadConfig()),
): void {
  const stale = checkHarnessOrderRequest(change, deps);
  if (stale) {
    throw new Error(`Nothing was changed: ${stale}.`);
  }
  const order = change.accounts.map((account) => account.profileId);
  const outcome = editHarnessPool({ harness: change.harness, edit: { action: "order", order }, deps });
  if (!outcome.ok) {
    throw new Error(`Nothing was changed: ${outcome.message}`);
  }
  log.info(`evt=harness-pool-edited harness=${change.harness} action=order by=card`);
}

export type ApplyHarnessBindingDeps = Pick<HarnessBoundPoolDeps, "readRecord" | "writeRecord" | "readPool">;

/**
 * Apply an approved `harness-binding` confirmation card inside the gateway host:
 * re-checks the harness definition, transport mode, and target pool existence/name
 * before writing the binding as the operator's confirmed choice.
 */
export function applyHarnessBindingRequest(
  change: HarnessBindingRequestChange,
  deps: ApplyHarnessBindingDeps = {},
): PermissionRequestApplied {
  const definition = harnessDefinitionOf(change.harness);
  if (!definition) {
    throw new Error(`Nothing was changed: Arc defines no harness ${change.harness}.`);
  }
  const hadLegacyDefaultMachine =
    "defaultMachineId" in change && (change as Record<string, unknown>).defaultMachineId !== undefined;
  const hasEffectiveChange =
    change.poolId !== undefined || change.routingProfile !== undefined || change.quotaHoldPercent !== undefined;
  if (!hasEffectiveChange) {
    log.debug(`evt=harness-binding-noop harness=${change.harness} reason=default-machine-removed by=card`);
    return {
      outcomeData: {
        noOp: true,
        reason: HARNESS_DEFAULT_MACHINE_REMOVED_REASON,
      },
    };
  }
  if (hadLegacyDefaultMachine) {
    log.debug(`evt=harness-default-machine-ignored harness=${change.harness} via=card reason=removed`);
  }
  if (change.poolId !== undefined && definition.transportMode !== "endpoint-routed") {
    throw new Error(
      `Nothing was changed: ${definition.displayName} runs in machine-signed-in mode and cannot bind to an account pool.`,
    );
  }
  if (change.quotaHoldPercent !== undefined && definition.transportMode !== "machine-signed-in") {
    throw new Error(
      `Nothing was changed: ${definition.displayName} runs in endpoint-routed mode and does not use quotaHoldPercent.`,
    );
  }
  if (change.poolId !== undefined && change.poolId !== null && change.poolId !== DEFAULT_ACCOUNT_POOL_ID) {
    const livePool = (deps.readPool ?? readAccountPool)(change.poolId);
    if (!livePool) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolName ?? change.poolId} (${change.poolId}) no longer exists.`,
        "pool-missing",
      );
    }
    if (change.poolName && livePool.name.trim() !== change.poolName.trim()) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolId} was renamed to ${livePool.name} since this was asked. Ask again.`,
        "pool-renamed",
      );
    }
  }

  const updated = writeHarnessBinding(
    change.harness,
    {
      ...(change.poolId !== undefined ? { poolId: change.poolId } : {}),
      ...(change.routingProfile !== undefined ? { routingProfile: change.routingProfile } : {}),
      ...(change.quotaHoldPercent !== undefined ? { quotaHoldPercent: change.quotaHoldPercent } : {}),
    },
    deps,
  );
  log.info(
    `evt=harness-binding-set harness=${change.harness} mode=${definition.transportMode} pool=${updated.poolId ?? "-"} profile=${updated.routingProfile ?? "-"} quotaHoldPercent=${updated.quotaHoldPercent ?? "default"} by=card`,
  );
  return undefined;
}
