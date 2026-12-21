/**
 * The gateway's side of the operator-only `plugin-sdk/host-apps` calls (router for hosted customers, T-992c9b4b8aec;
 * interface: the router-for-hosted step 1 runtime seams interface).
 *
 * Every call first checks its caller at call time: it must be the `api` object the plugin registry built for an
 * operator extension (`plugins/operator-callers.ts`). Anything else is answered `operator_only` before anything is read
 * or changed. That guards against mistakes, such as an ordinary plugin calling what isn't meant for it; it is not a
 * security boundary, since every plugin shares this process and its stores (`plugins/operator-callers.ts`).
 *
 * Each call then runs the one existing copy of what it does: host-site's registry (`ensureOperatorHostApp`,
 * `removeOperatorHostApp`), `connect_router`'s core (`executeConnectRouterAsOperator`), `providers.delete`'s removal
 * (`removeProviderAfterGates`) and the Vault (`vault/operator-secrets.ts`). Expected refusals resolve; nothing here
 * throws to the extension, and no message holds a key value.
 */

import { getProvider } from "../agents/providers/store.js";
import {
  ensureOperatorHostApp,
  type OperatorHostAppDeclined,
  removeOperatorHostApp,
} from "../agents/tools/host-site.js";
import { executeConnectRouterAsOperator } from "../agents/tools/providers-connect-router.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type {
  HostAppOperatorCommonCode,
  HostAppOperatorRefusal,
  HostAppRouterDisconnectResult,
  HostAppsOperatorBridge,
} from "../plugins/host-apps-bridge.js";
import { operatorExtensionCallerId } from "../plugins/operator-callers.js";
import { deleteOperatorSecret, generateOperatorSecret, isOperatorSecretOwnedBy } from "../vault/operator-secrets.js";
import { registerPlatformCallerCheckerFor } from "./platform-caller.js";
import { isCliProxyProviderRecord, readRouterPanelMeta } from "./router-panel/config.js";
import {
  disconnectGate,
  leavesNoAccount,
  providerRemovalProfiles,
  removalLeavesEmpty,
  removalLeavesEmptyRefusal,
} from "./server-methods/disconnect-references.js";
import { removeProviderAfterGates } from "./server-methods/providers.js";

const log = createSubsystemLogger("gateway/host-apps-operator");

const OPERATOR_ONLY_MESSAGE = "Only an operator extension may make this call, with its own plugin api.";

export type HostAppsOperatorDeps = {
  disconnectGate?: typeof disconnectGate;
  removeProvider?: typeof removeProviderAfterGates;
  getProvider?: typeof getProvider;
  ownsItem?: (pluginId: string, itemId: string) => Promise<boolean | "unavailable">;
  /** What removing the provider would leave empty (pools, account orders); the real check by default. */
  leavesEmpty?: (provider: string) => Promise<ReturnType<typeof removalLeavesEmptyRefusal>>;
};

async function liveLeavesEmpty(provider: string): Promise<ReturnType<typeof removalLeavesEmptyRefusal>> {
  let going: string[];
  try {
    going = providerRemovalProfiles(provider);
  } catch {
    // The accounts the removal takes cannot be read: refuse rather than remove unchecked.
    return removalLeavesEmptyRefusal(provider, {
      pools: [],
      authOrder: [],
      unread: ["the account store cannot be read"],
    });
  }
  return removalLeavesEmptyRefusal(provider, await removalLeavesEmpty(going));
}

function operatorOnly(): HostAppOperatorRefusal<"operator_only"> {
  return { ok: false, code: "operator_only", message: OPERATOR_ONLY_MESSAGE };
}

/** An unexpected failure as a refusal: the error's kind only, so no material can ride on its text. */
function unavailable(what: string, error: unknown): HostAppOperatorRefusal<HostAppOperatorCommonCode> {
  const name = error instanceof Error ? error.name : "Error";
  log.warn(`evt=host-apps-operator-failed call=${what} error=${name}`);
  return { ok: false, code: "unavailable", message: `${what} failed unexpectedly (${name}).` };
}

function isDeclined<Code extends string>(outcome: object): outcome is OperatorHostAppDeclined<Code> {
  return "declined" in outcome;
}

/**
 * host-site's registry answers in its own terms (`OperatorHostAppDeclined`); the seam's `{ ok, code, message }` result
 * is built here, outside the agent-tool module, since it reaches only the operator extension and never an agent.
 */
function hostAppResult<T extends object, Code extends string>(
  outcome: T | OperatorHostAppDeclined<Code>,
): (T & { ok: true }) | HostAppOperatorRefusal<Code> {
  if (isDeclined<Code>(outcome)) {
    return { ok: false, code: outcome.declined, message: outcome.message };
  }
  return { ...outcome, ok: true };
}

/**
 * `disconnectRouterAsOperator`: `providers.delete` on a CLIProxyAPI row, through the same removal. Its references
 * gate is acknowledged with the list it has just read (the customer's tick is the consent, Plan Owner 7 Dec 2026).
 * It runs in process because the RPC refuses a linked router to anything but an operator admin connection, so it
 * keeps its own rule in that gate's place: only a row whose linked management key is an item this extension made
 * (`generateOperatorSecret`) is removed. A router the customer set up or linked themselves answers `not_owner`
 * (review P1-1, #1052; section 03: Arc never touches a router the customer set up).
 */
export async function disconnectRouterAsOperatorFor(
  pluginId: string,
  providerInput: string | undefined,
  deps: HostAppsOperatorDeps = {},
): Promise<HostAppRouterDisconnectResult> {
  const provider = (providerInput ?? "cliproxy").trim().toLowerCase();
  if (!provider) {
    return { ok: false, code: "invalid_params", message: "provider must be a non-empty string" };
  }
  const existing = (deps.getProvider ?? getProvider)(provider);
  if (!existing) {
    return { ok: true, removed: false, removedProfiles: [], removedVaultItems: [], vaultCleanupPending: false };
  }
  if (!isCliProxyProviderRecord(existing)) {
    return { ok: false, code: "not_router", message: `"${provider}" is not a CLIProxyAPI router connection.` };
  }
  const linkedKey = readRouterPanelMeta(existing.meta)?.managementKeyVaultItemId;
  const owned = linkedKey ? await (deps.ownsItem ?? isOperatorSecretOwnedBy)(pluginId, linkedKey) : false;
  if (owned === "unavailable") {
    return { ok: false, code: "unavailable", message: "The Vault could not be read to check who set up this router." };
  }
  if (!owned) {
    return {
      ok: false,
      code: "not_owner",
      message: `"${provider}" is not a router this extension set up (its management key is not one it made); nothing was removed.`,
    };
  }
  const gateOf = deps.disconnectGate ?? disconnectGate;
  let going: string[] = [];
  try {
    going = providerRemovalProfiles(provider);
  } catch {
    going = [];
  }
  const noAccountLeft = going.length > 0 && leavesNoAccount(going);
  let gate = await gateOf(provider, undefined, { noAccountLeft });
  // While a routing rule, an agent, a harness list, a cron job or a setting still uses the router, it stays: the
  // extension cannot acknowledge that away, and its message names what to change first. Only chats pinned to
  // it are acknowledged here (what they do on their next turn is the gate's answer to say).
  if (!gate.go && gate.payload.refuses !== false) {
    return { ok: false, code: "unavailable", message: gate.payload.message };
  }
  if (!gate.go) {
    gate = await gateOf(provider, gate.payload.check.fingerprint, { noAccountLeft });
    if (!gate.go) {
      return {
        ok: false,
        code: "unavailable",
        message: `What names ${provider} changed while it was being disconnected; nothing was removed. Try again.`,
      };
    }
  }
  // A pool or account order the removal would leave empty stays, as it does for the operator's own removal.
  const leavesEmpty = await (deps.leavesEmpty ?? liveLeavesEmpty)(provider);
  if (leavesEmpty) {
    return { ok: false, code: "unavailable", message: leavesEmpty.message };
  }
  const removal = await (deps.removeProvider ?? removeProviderAfterGates)(provider, {
    isPlanProvider: false,
    planProfiles: [],
  });
  log.info(
    `evt=router-operator-disconnect plugin=${pluginId} provider=${provider} profiles=${removal.removedProfiles.length} vaultItems=${removal.removedVaultItems.length} leftovers=${removal.routerClientKeyLeftovers?.length ?? 0}`,
  );
  const { ok: _ok, ...rest } = removal;
  return { ok: true, removed: true, ...rest };
}

/** The bridge `installPlayerOneHttpRoutes` registers. */
export function createHostAppsOperatorBridge(deps: HostAppsOperatorDeps = {}): HostAppsOperatorBridge {
  return {
    ensureHostApp: async (caller, spec) => {
      const pluginId = operatorExtensionCallerId(caller);
      if (!pluginId) {
        return operatorOnly();
      }
      try {
        return hostAppResult(await ensureOperatorHostApp(pluginId, spec));
      } catch (error) {
        return unavailable("ensureHostApp", error);
      }
    },
    removeHostApp: async (caller, id) => {
      const pluginId = operatorExtensionCallerId(caller);
      if (!pluginId) {
        return operatorOnly();
      }
      try {
        return hostAppResult(await removeOperatorHostApp(pluginId, id));
      } catch (error) {
        return unavailable("removeHostApp", error);
      }
    },
    connectRouterAsOperator: async (caller, params) => {
      const pluginId = operatorExtensionCallerId(caller);
      if (!pluginId) {
        return operatorOnly();
      }
      try {
        return await executeConnectRouterAsOperator(pluginId, params ?? {});
      } catch (error) {
        return unavailable("connectRouterAsOperator", error);
      }
    },
    disconnectRouterAsOperator: async (caller, provider) => {
      const pluginId = operatorExtensionCallerId(caller);
      if (!pluginId) {
        return operatorOnly();
      }
      try {
        return await disconnectRouterAsOperatorFor(pluginId, provider, deps);
      } catch (error) {
        return unavailable("disconnectRouterAsOperator", error);
      }
    },
    generateOperatorSecret: async (caller, params) => {
      const pluginId = operatorExtensionCallerId(caller);
      if (!pluginId) {
        return operatorOnly();
      }
      try {
        return await generateOperatorSecret(pluginId, params);
      } catch (error) {
        return unavailable("generateOperatorSecret", error);
      }
    },
    deleteOperatorSecret: async (caller, ref) => {
      const pluginId = operatorExtensionCallerId(caller);
      if (!pluginId) {
        return operatorOnly();
      }
      try {
        return await deleteOperatorSecret(pluginId, ref);
      } catch (error) {
        return unavailable("deleteOperatorSecret", error);
      }
    },
    registerPlatformCallerChecker: (caller, checker) => {
      const pluginId = operatorExtensionCallerId(caller);
      if (!pluginId) {
        return operatorOnly();
      }
      return registerPlatformCallerCheckerFor(pluginId, checker);
    },
  };
}
