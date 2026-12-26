import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { listAcpSessionEntries } from "../../acp/runtime/session-meta.js";
import { HARNESS_NAME_PATTERN } from "../../agents/harness-scope.js";
import { listHarnessSidekickComputers } from "../../agents/harnesses/machine-sign-in-usage.js";
import { DEFAULT_ACCOUNT_POOL_ID, normalizeAccountPoolId, readAccountPool } from "../../agents/routing/pools-store.js";
import { readRunOperatorText } from "../../agents/run-operator-text.js";
import { InvalidCursorError } from "../../backup/paging.js";
import { isBillingPhrase } from "../../canon/billing-phrase.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isPairedComputer } from "../../machines/paired.js";
import { platformOf } from "../../machines/platform.js";
import { listLiveSeatKeys } from "../../seat-keys/store.js";
import { resolveShownDeviceName } from "../../shared/device-name.js";
import { isChatGenerationTrashed } from "../../trash/store.js";
import { defaultHarnessPoolEditDeps, editHarnessPool, type HarnessPoolEdit } from "../harness-pool/edits.js";
import { readHarnessQuotaHoldPercent } from "../harness-pool/list-store.js";
import {
  DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
  buildMachineQuotaSnapshot,
  defaultMachineQuotaStoreId,
  normalizeQuotaHoldPercent,
} from "../harness-pool/machine-quota-store.js";
import { createMachineQuotaRunnerDeps, refreshHarnessMachineQuotas } from "../harness-pool/machine-quota.js";
import { listHarnessMachineSignIns, refreshHarnessMachineSignIns } from "../harness-pool/machine-sign-in-probe.js";
import {
  isHarnessMachineReauthInProgress,
  startHarnessMachineSignInReauth,
} from "../harness-pool/machine-sign-in-reauth.js";
import { HARNESS_POOL_OTHER_PROJECT_CODE } from "../harness-pool/other-pools.js";
import { readEffectiveHarnessPoolForSession, readHarnessOverview } from "../harness-pool/overview.js";
import { writeHarnessBinding } from "../harness-pool/pool-binding.js";
import { writeHarnessSetting } from "../harness-pool/reporting-store.js";
import { signInHomeStore } from "../harness-pool/sign-in-home-store.js";
import { confirmSignInIdentity } from "../harness-pool/sign-in-identity-confirm.js";
import { defaultHarnessPoolViewDeps, readHarnessPoolView } from "../harness-pool/view.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isInternalLoopbackToolCaller, isOperatorCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import { resetHarnessSettingsHandler } from "./harness-settings-reset.js";
import { listMergedNodes } from "./nodes-merged.js";
import type { GatewayClient, GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";

/**
 * The Admin Harnesses page's read of one harness's pool (`harness-pool/view.ts`): its routing rule, its own list of
 * accounts and where each stands, what could be added, and its live sessions with the account each is on.
 * READ-scoped: it carries no credential, and changes nothing. The page writes the rule through `routing.set`.
 *
 * And the list's three edits (`harness-pool/edits.ts`), which the page and the `harness_pools` tool call: add an
 * account (at a place in the list, or the end), take one out, set the order. Anyone with the method may make them,
 * except that an account that can bill goes in only with the operator's yes: their own add from the page, which is
 * recorded as their yes, or their Allow on the `harness-pool` card an agent raises (applied in the gateway, not here).
 * And an edit that moves an account that can bill ahead of one that cannot is the operator's too: an agent's is refused
 * (`bills_first`), and the tool asks on a card.
 *
 * And its two settings (`harness-pool/reporting.ts`): whether its sessions report to its maker, and load its maker's
 * connectors (`harnesses.settings.set`: on, off, or back to the default, off). The page sets them
 * for the operator; the `harness_pools` tool only on the operator's own message in the turn, checked in the tool.
 *
 * And the reset of stored settings that are damaged (`harnesses.settings.reset`, `harness-settings-reset.ts`).
 */

function isTrashed(sessionKey: string, sessionId: string): boolean {
  try {
    return isChatGenerationTrashed(sessionKey, sessionId);
  } catch {
    return false;
  }
}

const log = createSubsystemLogger("gateway/harness-pool");

const PROFILE_ID = /^[^\s]{1,200}$/u;

function harnessOf(params: Record<string, unknown>): string | undefined {
  const harness = typeof params.harness === "string" ? params.harness.trim().toLowerCase() : "";
  return HARNESS_NAME_PATTERN.test(harness) ? harness : undefined;
}

function profileOf(params: Record<string, unknown>): string | undefined {
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  return PROFILE_ID.test(profileId) ? profileId : undefined;
}

/** The edit the params name, or the reason they name none. */
function editOf(method: string, params: Record<string, unknown>): HarnessPoolEdit | string {
  if (method === "harnesses.pool.order") {
    const order = Array.isArray(params.order) ? params.order : undefined;
    return order && order.length <= 200 && order.every((id) => typeof id === "string" && PROFILE_ID.test(id))
      ? { action: "order", order: order as string[] }
      : "harnesses.pool.order needs order: the list's account ids in the order to try them";
  }
  const profileId = profileOf(params);
  if (!profileId) {
    return `${method} needs profileId: an account id`;
  }
  if (method === "harnesses.pool.remove") {
    return { action: "remove", profileId };
  }
  const position = params.position;
  if (position !== undefined && !(typeof position === "number" && Number.isInteger(position) && position >= 0)) {
    return "harnesses.pool.add's position is a place in the list, from 0";
  }
  return { action: "add", profileId, ...(position !== undefined ? { position } : {}) };
}

const editHandler =
  (method: "harnesses.pool.add" | "harnesses.pool.remove" | "harnesses.pool.order"): GatewayRequestHandler =>
  async ({ params, respond, client }) => {
    const harness = harnessOf(params);
    const edit = editOf(method, params);
    if (!harness || typeof edit === "string") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          harness ? (edit as string) : `${method} needs a harness name, such as claude or codex`,
        ),
      );
      return;
    }
    if (
      method === "harnesses.pool.add" &&
      params.confirmOtherProject !== undefined &&
      typeof params.confirmOtherProject !== "boolean"
    ) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.pool.add's confirmOtherProject must be a boolean"),
      );
      return;
    }
    try {
      const operator = isOperatorCaller(client);
      const outcome = editHarnessPool({
        harness,
        edit,
        ...(operator ? {} : { asksToPutAhead: true }),
        // The operator's own add is their yes, for how the page showed the account billing (`phrase`, when it sends it)
        // and any explicit cross-project confirmation (`confirmOtherProject: true`); anyone else's add of an account
        // that can bill or belongs to another project is refused here, and an agent asks on a card instead.
        ...(operator && edit.action === "add"
          ? {
              yes: {
                via: "page" as const,
                ...(isBillingPhrase(params.phrase) ? { phrase: params.phrase } : {}),
                ...(params.confirmOtherProject === true ? { confirmOtherProject: true } : {}),
              },
            }
          : {}),
        deps: defaultHarnessPoolEditDeps(loadConfig()),
      });
      if (!outcome.ok) {
        const neutralOtherProject = !operator && outcome.code === HARNESS_POOL_OTHER_PROJECT_CODE;
        const refusalPayload = {
          code: outcome.code,
          ...(outcome.phrase ? { phrase: outcome.phrase } : {}),
          ...(!neutralOtherProject && outcome.otherProject ? { otherProject: outcome.otherProject } : {}),
          ...(!neutralOtherProject && outcome.harnessProject ? { harnessProject: outcome.harnessProject } : {}),
          ...(!neutralOtherProject && outcome.unresolvedProject ? { unresolvedProject: true } : {}),
          // The neutral refusal names nothing of another project's account: the harness_pools tool reads what its card
          // needs in the gateway itself.
          ...(!neutralOtherProject && outcome.provider ? { provider: outcome.provider } : {}),
          ...(!neutralOtherProject && outcome.label ? { label: outcome.label } : {}),
          ...(!neutralOtherProject && outcome.fingerprint ? { fingerprint: outcome.fingerprint } : {}),
          ...(outcome.ahead ? { ahead: outcome.ahead, accounts: outcome.accounts, before: outcome.before } : {}),
        };
        const message = neutralOtherProject
          ? `${edit.action === "add" ? edit.profileId : "This account"} belongs to another project and requires the operator's approval on a card.`
          : outcome.message;
        respond(false, refusalPayload, errorShape(ErrorCodes.INVALID_REQUEST, message, { details: refusalPayload }));
        return;
      }
      if (outcome.changed) {
        log.info(
          `evt=harness-pool-edited harness=${harness} action=${edit.action}${edit.action === "order" ? "" : ` profile=${edit.profileId}`} by=${operator ? "operator" : "agent"}${outcome.confirmedOtherProject ? ` otherProject=${JSON.stringify(outcome.confirmedOtherProject)}` : ""}`,
        );
      }
      respond(
        true,
        {
          ok: true,
          harness,
          changed: outcome.changed,
          list: outcome.list,
          ...(outcome.inOtherProject ? { inOtherProject: true } : {}),
        },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  };

const SETTINGS = ["reporting", "connectors"] as const;
const SETTING_VALUES = ["on", "off", "default"] as const;

const setSetting: GatewayRequestHandler = async ({ params, respond, client }) => {
  const harness = harnessOf(params);
  const definition = harness ? harnessDefinitionOf(harness) : undefined;
  if (!harness || !definition) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        !harness
          ? "harnesses.settings.set needs a harness name, such as claude or codex"
          : `harnesses.settings.set: Arc defines no harness ${harness}`,
      ),
    );
    return;
  }

  // Ignore the removed installation-wide defaultMachineId field for older clients without writing anything.
  const hasIgnoredDefaultMachineId = "defaultMachineId" in params && params.defaultMachineId !== undefined;
  if (hasIgnoredDefaultMachineId) {
    log.debug(`evt=harness-default-machine-ignored harness=${harness} reason=removed`);
  }

  // Unified binding fields (D-1203): poolId, routingProfile (Mode 1), quotaHoldPercent (Mode 2).
  // Global harness bindings alter payer/routing/quota boundaries across sessions, so direct RPC
  // mutations require owner operator provenance (`isOwnerOperatorCaller`); agents request binding
  // changes via a `harness-binding` operator confirmation card (`harness_pools` action="set").
  const hasBindingPatch =
    params.poolId !== undefined || params.routingProfile !== undefined || params.quotaHoldPercent !== undefined;
  if (hasBindingPatch) {
    if (!isOwnerOperatorCaller(client)) {
      respond(
        false,
        {
          code: "needs_operator_confirmation",
          requiresConfirmation: true,
          harness,
        },
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `Changing ${definition.displayName}'s pool, routing profile, or quota hold requires the operator's own connection or approval on a confirmation card.`,
        ),
      );
      return;
    }
    let poolId: string | null | undefined;
    if ("poolId" in params && params.poolId !== undefined) {
      if (definition.transportMode !== "endpoint-routed") {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `${definition.displayName} runs in machine-signed-in mode and cannot bind to an account pool.`,
          ),
        );
        return;
      }
      if (params.poolId === null || params.poolId === "") {
        poolId = null;
      } else {
        try {
          poolId = normalizeAccountPoolId(params.poolId);
        } catch {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.settings.set: invalid poolId"));
          return;
        }
        if (poolId !== DEFAULT_ACCOUNT_POOL_ID && !readAccountPool(poolId)) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, `harnesses.settings.set: account pool "${poolId}" does not exist`),
          );
          return;
        }
      }
    }
    let routingProfile: string | null | undefined;
    if ("routingProfile" in params && params.routingProfile !== undefined) {
      if (params.routingProfile === null || params.routingProfile === "") {
        routingProfile = null;
      } else if (typeof params.routingProfile === "string" && params.routingProfile.trim().length <= 120) {
        routingProfile = params.routingProfile.trim();
      } else {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.settings.set: invalid routingProfile"),
        );
        return;
      }
    }
    let quotaHoldPercent: number | null | undefined;
    if ("quotaHoldPercent" in params && params.quotaHoldPercent !== undefined) {
      if (definition.transportMode !== "machine-signed-in") {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `${definition.displayName} runs in endpoint-routed mode and does not use quotaHoldPercent.`,
          ),
        );
        return;
      }
      if (params.quotaHoldPercent === null) {
        quotaHoldPercent = null;
      } else {
        const normalized = normalizeQuotaHoldPercent(params.quotaHoldPercent);
        if (normalized === undefined) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              "harnesses.settings.set: quotaHoldPercent must be an integer between 0 and 50, or null for default",
            ),
          );
          return;
        }
        quotaHoldPercent = normalized;
      }
    }
    try {
      const updated = writeHarnessBinding(harness, {
        ...(poolId !== undefined ? { poolId } : {}),
        ...(routingProfile !== undefined ? { routingProfile } : {}),
        ...(quotaHoldPercent !== undefined ? { quotaHoldPercent } : {}),
      });
      // Optional reporting/connectors setting alongside binding fields.
      const setting = SETTINGS.find((one) => one === params.setting);
      const value = SETTING_VALUES.find((one) => one === params.value);
      if (setting && value) {
        writeHarnessSetting(harness, setting, value);
      }
      log.info(
        `evt=harness-binding-set harness=${harness} mode=${definition.transportMode} pool=${updated.poolId ?? "-"} profile=${updated.routingProfile ?? "-"} quotaHoldPercent=${updated.quotaHoldPercent ?? DEFAULT_MACHINE_QUOTA_HOLD_PERCENT} by=operator`,
      );
      respond(
        true,
        {
          ok: true,
          harness,
          transportMode: definition.transportMode,
          ...(updated.poolId ? { poolId: updated.poolId } : {}),
          ...(updated.routingProfile ? { routingProfile: updated.routingProfile } : {}),
          ...(definition.transportMode === "machine-signed-in"
            ? { quotaHoldPercent: updated.quotaHoldPercent ?? DEFAULT_MACHINE_QUOTA_HOLD_PERCENT }
            : {}),
        },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
    return;
  }

  if (hasIgnoredDefaultMachineId && params.setting === undefined && params.value === undefined) {
    respond(true, { ok: true, harness, transportMode: definition.transportMode }, undefined);
    return;
  }

  const setting = SETTINGS.find((one) => one === params.setting);
  const value = SETTING_VALUES.find((one) => one === params.value);
  const problem = !setting
    ? "harnesses.settings.set needs setting: reporting or connectors (or poolId, routingProfile, quotaHoldPercent)"
    : !value
      ? "harnesses.settings.set needs value: on, off, or default"
      : setting === "reporting" && !("off" in definition.reporting)
        ? `${definition.displayName} sends no reports of its own: there is nothing to turn off`
        : setting === "connectors" && !definition.connectors
          ? `${definition.displayName} loads no connectors of its own: there is nothing to turn off`
          : undefined;
  if (problem || !setting || !value) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, problem ?? "harnesses.settings.set: bad params"));
    return;
  }
  const requestedRunId = typeof params.requestedRunId === "string" ? params.requestedRunId.trim() : undefined;
  const authorizedLoopbackOperatorTurn =
    isInternalLoopbackToolCaller(client) && Boolean(requestedRunId && readRunOperatorText(requestedRunId));
  if (!isOwnerOperatorCaller(client) && !authorizedLoopbackOperatorTurn) {
    respond(
      false,
      {
        code: "operator_only",
        harness,
      },
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        `Changing ${definition.displayName}'s ${setting} setting requires the operator's own connection or a turn started by the operator's own message.`,
        { details: { code: "operator_only" } },
      ),
    );
    return;
  }
  try {
    writeHarnessSetting(harness, setting, value);
    log.info(
      `evt=harness-setting-set harness=${harness} setting=${setting} value=${value} by=${isOperatorCaller(client) ? "operator" : "agent"}`,
    );
    respond(true, { ok: true, harness, setting, value }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

function isHarnessReadCaller(client: GatewayClient | null | undefined): boolean {
  return isOperatorCaller(client) || isInternalLoopbackToolCaller(client);
}

function buildQuotaHandler(mode: "get" | "refresh"): GatewayRequestHandler {
  return async ({ params, respond, client, context }) => {
    if (mode === "refresh" && !isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Refreshing machine quota requires the operator's own connection.", {
          details: { code: "operator_only" },
        }),
      );
      return;
    }
    const redactSignInDetails = mode === "get" && !isHarnessReadCaller(client);
    const harness = harnessOf(params);
    const definition = harness ? harnessDefinitionOf(harness) : undefined;
    if (!harness || !definition) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          !harness
            ? `harnesses.quota.${mode} needs a harness name, such as antigravity`
            : `harnesses.quota.${mode}: Arc defines no harness ${harness}`,
        ),
      );
      return;
    }
    const rawNodeId = params.nodeId;
    if (
      rawNodeId !== undefined &&
      (typeof rawNodeId !== "string" || !rawNodeId.trim() || rawNodeId.trim().length > 200)
    ) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `harnesses.quota.${mode}: invalid nodeId`));
      return;
    }
    const nodeIdFilter = typeof rawNodeId === "string" ? rawNodeId.trim() : undefined;
    const rawStoreId = params.storeId;
    if (rawStoreId !== undefined && typeof rawStoreId !== "string") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `harnesses.quota.${mode}: invalid storeId`));
      return;
    }
    const storeIdFilter = typeof rawStoreId === "string" ? rawStoreId.trim().toLowerCase() : undefined;
    if (storeIdFilter === "desktop") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `harnesses.quota.${mode}: desktop store is forbidden (desktop_store_forbidden)`,
        ),
      );
      return;
    }
    if (storeIdFilter !== undefined && storeIdFilter !== "default" && storeIdFilter !== "file") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `harnesses.quota.${mode}: invalid storeId (expected 'default' or 'file')`,
        ),
      );
      return;
    }
    try {
      let refreshOutcome: { refreshedNodeIds: string[]; throttledNodeIds: string[] } | undefined;
      if (mode === "refresh") {
        refreshOutcome = await refreshHarnessMachineQuotas({
          harness,
          ...(nodeIdFilter ? { nodeId: nodeIdFilter } : {}),
          force: true,
          ...(context?.nodeRegistry ? { deps: createMachineQuotaRunnerDeps(context.nodeRegistry) } : {}),
        });
      }
      const now = Date.now();
      const thresholdPercent = readHarnessQuotaHoldPercent(harness);
      const nodes = await listMergedNodes(context?.nodeRegistry);
      const pairedComputers = nodes.filter((node) => isPairedComputer(node));
      const matchedNodes =
        !redactSignInDetails && nodeIdFilter
          ? pairedComputers.filter((node) => node.nodeId === nodeIdFilter)
          : pairedComputers;
      // One snapshot per sign-in: the account's own home on each computer, and each home of its own an agent uses
      // there (POSIX only), as its `home:<name>` store.
      const homesByNode = new Map<string, string[]>();
      for (const { computer } of listHarnessSidekickComputers(harness)) {
        if (computer.home) {
          homesByNode.set(computer.nodeId, [...(homesByNode.get(computer.nodeId) ?? []), computer.home]);
        }
      }
      const machines = matchedNodes
        .flatMap((node) => {
          const displayName = resolveShownDeviceName(node)?.trim() || node.nodeId;
          const online = node.connected === true;
          const homes = platformOf(node.platform) === "windows" ? [] : (homesByNode.get(node.nodeId) ?? []);
          return [
            {
              nodeId: node.nodeId,
              storeId: defaultMachineQuotaStoreId(node.platform),
              displayName,
              online,
              quota: buildMachineQuotaSnapshot({ harness, nodeId: node.nodeId, online, thresholdPercent, now }),
            },
            ...homes.map((home) => ({
              nodeId: node.nodeId,
              home,
              storeId: signInHomeStore(home).storeId,
              displayName: `${displayName} (~/${home})`,
              online,
              quota: buildMachineQuotaSnapshot({ harness, nodeId: node.nodeId, home, online, thresholdPercent, now }),
            })),
          ];
        })
        .toSorted((a, b) => Number(b.online) - Number(a.online) || a.displayName.localeCompare(b.displayName));
      if (!redactSignInDetails && nodeIdFilter && machines.length === 0) {
        const storeId = defaultMachineQuotaStoreId();
        machines.push({
          nodeId: nodeIdFilter,
          storeId,
          displayName: nodeIdFilter,
          online: false,
          quota: buildMachineQuotaSnapshot({
            harness,
            nodeId: nodeIdFilter,
            online: false,
            thresholdPercent,
            now,
          }),
        });
      }
      const returnedMachines = redactSignInDetails
        ? machines.map(({ online, quota }) => ({ online, quota }))
        : machines;
      respond(
        true,
        {
          harness,
          now,
          hold: { thresholdPercent },
          machines: returnedMachines,
          ...(refreshOutcome ? refreshOutcome : {}),
        },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  };
}

export const harnessesHandlers: GatewayRequestHandlers = {
  "harnesses.settings.set": setSetting,
  "harnesses.settings.reset": resetHarnessSettingsHandler,
  "harnesses.pool.add": editHandler("harnesses.pool.add"),
  "harnesses.pool.remove": editHandler("harnesses.pool.remove"),
  "harnesses.pool.order": editHandler("harnesses.pool.order"),
  "harnesses.signIns.list": async ({ params, respond, client, context }) => {
    if (!isHarnessReadCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Reading harness sign-ins requires an operator or internal tool connection.",
          { details: { code: "operator_only" } },
        ),
      );
      return;
    }
    const rawHarness = params.harness;
    if (
      rawHarness !== undefined &&
      (typeof rawHarness !== "string" || !HARNESS_NAME_PATTERN.test(rawHarness.trim().toLowerCase()))
    ) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.signIns.list: invalid harness"));
      return;
    }
    const rawMachine = params.machine;
    if (rawMachine !== undefined && typeof rawMachine !== "string") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.signIns.list: invalid machine"));
      return;
    }
    try {
      const result = await listHarnessMachineSignIns(
        {
          ...(typeof rawHarness === "string" && rawHarness.trim() ? { harness: rawHarness.trim().toLowerCase() } : {}),
          ...(typeof rawMachine === "string" && rawMachine.trim() ? { machine: rawMachine.trim().toLowerCase() } : {}),
        },
        {
          listNodes: () => listMergedNodes(context?.nodeRegistry),
          nodeRegistry: context?.nodeRegistry,
          isReauthInProgress: isHarnessMachineReauthInProgress,
        },
      );
      respond(true, result, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
  "harnesses.signIns.refresh": async ({ params, respond, client, context }) => {
    if (!isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Refreshing harness sign-ins requires the operator's own connection.", {
          details: { code: "operator_only" },
        }),
      );
      return;
    }
    const rawHarness = params.harness;
    if (
      rawHarness !== undefined &&
      (typeof rawHarness !== "string" || !HARNESS_NAME_PATTERN.test(rawHarness.trim().toLowerCase()))
    ) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.signIns.refresh: invalid harness"));
      return;
    }
    const rawMachine = params.machine;
    if (rawMachine !== undefined && typeof rawMachine !== "string") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.signIns.refresh: invalid machine"));
      return;
    }
    try {
      const result = await refreshHarnessMachineSignIns(
        {
          ...(typeof rawHarness === "string" && rawHarness.trim() ? { harness: rawHarness.trim().toLowerCase() } : {}),
          ...(typeof rawMachine === "string" && rawMachine.trim() ? { machine: rawMachine.trim().toLowerCase() } : {}),
        },
        {
          listNodes: () => listMergedNodes(context?.nodeRegistry),
          nodeRegistry: context?.nodeRegistry,
          isReauthInProgress: isHarnessMachineReauthInProgress,
        },
      );
      respond(true, result, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
  "harnesses.signIns.reauth": async ({ params, respond, client, context }) => {
    if (!isOperatorCaller(client)) {
      respond(
        false,
        { code: "needs_operator_confirmation", requiresConfirmation: true },
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Starting interactive harness sign-in on a paired computer requires the operator's own connection.",
        ),
      );
      return;
    }
    const harness = harnessOf(params);
    const machine = typeof params.machine === "string" ? params.machine.trim().toLowerCase() : "";
    const storeId = typeof params.storeId === "string" ? params.storeId.trim().toLowerCase() : "";
    if (!harness || !machine || !storeId) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.signIns.reauth requires harness, machine, and storeId"),
      );
      return;
    }
    try {
      const outcome = await startHarnessMachineSignInReauth(
        { harness, machine, storeId },
        {
          nodeRegistry: context?.nodeRegistry,
          probeDeps: {
            listNodes: () => listMergedNodes(context?.nodeRegistry),
            nodeRegistry: context?.nodeRegistry,
            isReauthInProgress: isHarnessMachineReauthInProgress,
          },
        },
      );
      if (!outcome.ok) {
        respond(false, { code: outcome.code }, errorShape(ErrorCodes.INVALID_REQUEST, outcome.message));
        return;
      }
      respond(true, outcome, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
  "harnesses.signIns.confirmIdentity": async ({ params, respond, client }) => {
    // Only the operator confirms who a sign-in is: an agent (loopback, API key, test client) is asked to raise it.
    if (!isOperatorCaller(client)) {
      respond(
        false,
        { code: "needs_operator_confirmation", requiresConfirmation: true },
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Confirming which account a machine sign-in is requires the operator's own connection.",
        ),
      );
      return;
    }
    const harness = harnessOf(params);
    const machine = typeof params.machine === "string" ? params.machine.trim().toLowerCase() : "";
    const storeId = typeof params.storeId === "string" ? params.storeId.trim().toLowerCase() : "";
    if (!harness || !machine || !storeId) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "harnesses.signIns.confirmIdentity requires harness, machine, and storeId",
        ),
      );
      return;
    }
    try {
      const outcome = await confirmSignInIdentity({ harness, machine, storeId });
      if (!outcome.ok) {
        respond(false, { code: outcome.code }, errorShape(ErrorCodes.INVALID_REQUEST, outcome.message));
        return;
      }
      log.info(`evt=harness-sign-in-identity-confirmed harness=${harness} machine=${machine} store=${storeId}`);
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
  "harnesses.quota.get": buildQuotaHandler("get"),
  "harnesses.quota.refresh": buildQuotaHandler("refresh"),
  "harnesses.overview.get": async ({ params, respond, client, context }) => {
    if (!isHarnessReadCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Reading harness overview requires an operator or internal tool connection.",
          { details: { code: "operator_only" } },
        ),
      );
      return;
    }
    const rawAgentId = params.agentId;
    if (rawAgentId !== undefined && typeof rawAgentId !== "string") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.overview.get: agentId must be a string"),
      );
      return;
    }
    const agentId = typeof rawAgentId === "string" && rawAgentId.trim() ? rawAgentId.trim() : undefined;
    try {
      const cfg = loadConfig();
      const overview = await readHarnessOverview(agentId ? { agentId } : {}, {
        cfg,
        listNodes: () => listMergedNodes(context?.nodeRegistry),
        sessions: async () =>
          (await listAcpSessionEntries({ cfg })).flatMap(({ sessionKey, entry, acp }) =>
            entry && acp && !isTrashed(sessionKey, entry.sessionId) ? [{ sessionKey, entry, acp }] : [],
          ),
        hasLiveTurn: (sessionKey) => getAcpSessionManager().hasLiveTurn(sessionKey),
      });
      respond(true, overview, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
  "harnesses.pool.effective": async ({ params, respond, client }) => {
    if (!isHarnessReadCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Reading a session's effective harness pool requires an operator or internal tool connection.",
          { details: { code: "operator_only" } },
        ),
      );
      return;
    }
    const sessionKey = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
    const harness = harnessOf(params);
    if (!sessionKey) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.pool.effective needs a sessionKey"));
      return;
    }
    if (!harness) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "harnesses.pool.effective needs a harness name, such as claude or codex",
        ),
      );
      return;
    }
    try {
      const cfg = loadConfig();
      const result = readEffectiveHarnessPoolForSession({ sessionKey, harness, cfg });
      respond(true, result, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
  "harnesses.pool.get": async ({ params, respond, client, context }) => {
    if (!isHarnessReadCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Reading a harness pool requires an operator or internal tool connection.",
          { details: { code: "operator_only" } },
        ),
      );
      return;
    }
    const harness = typeof params.harness === "string" ? params.harness.trim().toLowerCase() : "";
    if (!HARNESS_NAME_PATTERN.test(harness)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.pool.get needs a harness name, such as claude or codex"),
      );
      return;
    }
    const older = params.older;
    const cursor = params.cursor;
    const limit = params.limit;
    if (
      (older !== undefined && typeof older !== "boolean") ||
      (cursor !== undefined && (typeof cursor !== "string" || cursor.length === 0)) ||
      (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1))
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "harnesses.pool.get pages older sessions with older (true or false), cursor (the last page's nextCursor) and limit (a whole number of at least 1)",
        ),
      );
      return;
    }
    try {
      const cfg = loadConfig();
      const view = await readHarnessPoolView(
        harness,
        defaultHarnessPoolViewDeps(cfg, {
          // The harness's own rows only, before the trash check, which is a read per row.
          sessions: async () =>
            (await listAcpSessionEntries({ cfg })).flatMap(({ sessionKey, entry, acp }) =>
              entry && acp?.agent?.trim().toLowerCase() === harness && !isTrashed(sessionKey, entry.sessionId)
                ? [{ sessionKey, entry, acp }]
                : [],
            ),
          seatKeysOf: (sessionKey) => listLiveSeatKeys({ sessionKey }).map((seat) => seat.keyId),
          hasLiveTurn: (sessionKey) => getAcpSessionManager().hasLiveTurn(sessionKey),
          nodes: () => listMergedNodes(context?.nodeRegistry),
        }),
        {
          ...(older !== undefined ? { older } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      );
      respond(true, view, undefined);
    } catch (err) {
      if (err instanceof InvalidCursorError) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "invalid harnesses.pool.get cursor: pass back a nextCursor unchanged"),
        );
        return;
      }
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
