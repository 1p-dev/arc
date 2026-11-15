import { foldSourcesRefusal } from "../../knowledge/fold-sources/store-errors.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The `memory_accounts.*` runtime methods: the Accounts page's Memory group
 * and the Memories page's connected memories (private-repo/1p/plans/
 * memory-space-providers/sections/03-accounts-billing-and-access.md). `list`
 * reads; the rest write, `spaces` among them because it asks the provider with
 * the account's key. The work is
 * `memory-providers/accounts/`'s; these only carry it.
 */

function rpcError(error: unknown): Record<string, unknown> {
  // A page never shows a code: a store refusal comes back as its sentence (`store-errors.ts`).
  const refusal = foldSourcesRefusal(error, "memory_accounts_failed");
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

export const memoryAccountsHandlers: GatewayRequestHandlers = {
  "memory_accounts.list": async ({ respond }) => {
    try {
      const [{ listMemoryAccounts, listMemoryProviderChoices }, { listConnectedMemories }] = await Promise.all([
        views(),
        connected(),
      ]);
      respond(true, {
        accounts: listMemoryAccounts(),
        providers: listMemoryProviderChoices(),
        memories: listConnectedMemories(),
      });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.add": async ({ params, respond }) => {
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

  "memory_accounts.set_place": async ({ params, respond }) => {
    try {
      const p = paramsOf(params);
      const { setMemoryAccountPlace } = await accounts();
      respond(true, { account: await setMemoryAccountPlace(p.id, p.place, { confirm: p.confirm === true }) });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.remove": async ({ params, respond }) => {
    try {
      const { removeMemoryAccount } = await accounts();
      respond(true, await removeMemoryAccount(paramsOf(params).id));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.spaces": async ({ params, respond }) => {
    try {
      const { listMemoryAccountSpaces } = await accounts();
      respond(true, { spaces: await listMemoryAccountSpaces(paramsOf(params).id) });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.connect": async ({ params, respond }) => {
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
        }),
      });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.update_connection": async ({ params, respond }) => {
    try {
      const p = paramsOf(params);
      const { updateMemoryConnection } = await memories();
      respond(true, {
        memory: await updateMemoryConnection({
          source: p.source,
          projects: p.projects,
          everyProject: p.everyProject,
          access: p.access,
        }),
      });
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "memory_accounts.disconnect": async ({ params, respond }) => {
    try {
      const { disconnectMemory } = await memories();
      respond(true, await disconnectMemory(paramsOf(params).source));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },
};
