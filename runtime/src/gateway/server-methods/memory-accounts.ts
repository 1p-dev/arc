import { foldSourcesRefusal } from "../../knowledge/fold-sources/store-errors.js";
import { MemorySpaceRefusal } from "../../memory-space-registry/refusal.js";
import { isInternalLoopbackToolCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import { MEMORY_ACCOUNTS_REFUSALS, withRefusalLog } from "./refusal-log.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The `memory_accounts.*` runtime methods: the Accounts page's Memory group
 * and the Memories page's connected memories (private-repo/1p/plans/
 * memory-space-providers/sections/03-accounts-billing-and-access.md). `list`
 * reads; the rest write, `spaces` among them because it asks the provider with
 * the account's key. The work is
 * `memory-providers/accounts/`'s; these only carry it.
 *
 * `copy_plan`, `copy_start` and `copy_status` are the page's Copy to Fold
 * (section 07, "Migrating a space to Fold"), over the one copy in
 * `memory-providers/copy.ts` that the tool's card starts too. The page's
 * dialog is the operator's yes, so `copy_start` takes only the operator's own
 * call: an agent reaching it over the loopback is refused, and copies on the
 * card (the `memory_accounts` tool's `copy_start`).
 *
 * Every refusal is logged once with its code (`refusal-log.ts`).
 */

function rpcError(error: unknown): Record<string, unknown> {
  // A page never shows a code: a store refusal comes back as its sentence
  // (`store-errors.ts`), and the attach path's own refusal as it is.
  const refusal =
    error instanceof MemorySpaceRefusal ? error : foldSourcesRefusal(error, MEMORY_ACCOUNTS_REFUSALS.faultCode);
  return {
    error: refusal.code,
    message: refusal.message,
    ...(refusal.details ? { details: refusal.details } : {}),
  };
}

function paramsOf(params: unknown): Record<string, unknown> {
  return params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}

const accounts = () => import("../../memory-providers/accounts/service.js");
const views = () => import("../../memory-providers/accounts/views.js");
const connected = () => import("../../memory-providers/accounts/connected.js");
const memories = () => import("../../memory-providers/accounts/memories.js");
const copy = () => import("../../memory-providers/copy.js");
const copyRequest = () => import("../../memory-providers/copy-request.js");

const handlers: GatewayRequestHandlers = {
  "memory_accounts.list": async ({ respond }) => {
    try {
      const [{ listMemoryAccounts, listMemoryProviderChoices }, { listConnectAgainMemories, listConnectedMemories }] =
        await Promise.all([views(), connected()]);
      respond(true, {
        accounts: listMemoryAccounts(),
        providers: listMemoryProviderChoices(),
        memories: listConnectedMemories(),
        // Kept with their places, used by nothing until they are connected again from their account.
        connectAgain: listConnectAgainMemories(),
      });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.add": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may add memory accounts." });
      return;
    }
    try {
      const p = paramsOf(params);
      const { addMemoryAccount } = await accounts();
      respond(
        true,
        await addMemoryAccount({
          provider: p.provider,
          url: p.url,
          credentialRef: p.credentialRef,
          controlUrl: p.controlUrl,
        }),
      );
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  // An Arc app is refused `confirm` and `place: "automatic"` at the gate, before this (`apps/permissions/`).
  "memory_accounts.set_place": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may change memory account places." });
      return;
    }
    const p = paramsOf(params);
    try {
      const { setMemoryAccountPlace } = await accounts();
      respond(true, { account: await setMemoryAccountPlace(p.id, p.place, { confirm: p.confirm === true }) });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.remove": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may remove memory accounts." });
      return;
    }
    try {
      const { removeMemoryAccount } = await accounts();
      respond(true, await removeMemoryAccount(paramsOf(params).id));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.spaces": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may list memory account spaces." });
      return;
    }
    try {
      const { listMemoryAccountSpaces } = await accounts();
      respond(true, { spaces: await listMemoryAccountSpaces(paramsOf(params).id) });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.connect": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may connect memory spaces." });
      return;
    }
    try {
      const p = paramsOf(params);
      const { connectMemory } = await memories();
      respond(true, {
        memory: await connectMemory({
          account: p.account,
          space: p.space,
          title: p.title,
          projects: p.projects,
          everyProject: p.everyProject,
          access: p.access,
          confirmGlobalWrite: p.confirmGlobalWrite,
        }),
      });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.update_connection": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may update memory connections." });
      return;
    }
    try {
      const p = paramsOf(params);
      const { updateMemoryConnection } = await memories();
      respond(true, {
        memory: await updateMemoryConnection({
          source: p.source,
          projects: p.projects,
          everyProject: p.everyProject,
          access: p.access,
          confirmGlobalWrite: p.confirmGlobalWrite,
          project: p.project,
          searchMode: p.searchMode,
          passOn: p.passOn,
          inheritedAccess: p.inheritedAccess,
        }),
      });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.disconnect": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may disconnect memory spaces." });
      return;
    }
    try {
      const { disconnectMemory } = await memories();
      respond(true, await disconnectMemory(paramsOf(params).source));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.copy_plan": async ({ params, respond }) => {
    try {
      const { copyPlanView } = await copyRequest();
      respond(true, { plan: await copyPlanView(paramsOf(params)) });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.copy_start": async ({ params, respond, client }) => {
    if (!isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "operator_only",
        message:
          "Only the operator starts a copy with this call. An agent asks with memory_accounts action=copy_start, which puts it to the operator on a card.",
      });
      return;
    }
    try {
      const [{ copyRequestOf }, { startCopy }] = await Promise.all([copyRequest(), copy()]);
      const { space, account, target, projects, everyProject } = await copyRequestOf(paramsOf(params));
      respond(true, {
        copy: await startCopy({ space, account, ...(target ? { target } : {}), projects, everyProject }),
      });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.copy_status": async ({ params, respond }) => {
    try {
      const space = paramsOf(params).space;
      const { latestCopyOf } = await copy();
      respond(true, { copy: (typeof space === "string" && space.trim() ? latestCopyOf(space.trim()) : null) ?? null });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },
};

export const memoryAccountsHandlers: GatewayRequestHandlers = withRefusalLog(handlers, MEMORY_ACCOUNTS_REFUSALS);
