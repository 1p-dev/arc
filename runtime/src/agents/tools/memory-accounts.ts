/**
 * The `memory_accounts` tool: an agent adds and connects a memory account
 * through the same runtime methods the Accounts and Memories pages call
 * (`memory_accounts.*`, `providers.testAccount`), so what one can do the other
 * can, and each checks the same things
 * (private-repo/1p/plans/memory-space-providers/sections/08-setup-from-an-agent-and-the-ui.md).
 *
 * It exists for what words cannot do: holding a Vault reference, proving a
 * key and raising a card. The steps and when to offer them are the
 * memory-providers skill, which is this tool's guide. The key comes from the
 * Vault by reference and never through the chat; a key the agent may not send
 * where it names is refused (`agent-key.ts`). Using a paying account
 * automatically is the operator's yes on a card. Main and owner only; a
 * sandboxed agent is refused.
 *
 * Migrating one of the instance's Memory Spaces to another provider is here
 * too (`copy_plan`, `copy_start`, `copy_status`, the page methods' three
 * steps), since the migration also lists accounts and connects the new space:
 * one tool for the whole of it, which the memory-migration skill drives. So is
 * renaming any memory space (`update` with `title`, `memory-accounts-title.ts`),
 * the Memories page's rename.
 */

import { phraseCanBill } from "../../canon/billing-phrase.js";
import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
import { normaliseFoldEndpoint } from "../../knowledge/fold-sources/service.js";
import { FoldSourcesError, parseFoldSourceCredentialRef } from "../../knowledge/fold-sources/types.js";
import { agentKeyProblem } from "../../memory-providers/accounts/agent-key.js";
import { memoryPlaceChange } from "../../memory-providers/accounts/requests.js";
import { findStoredMemoryAccount } from "../../memory-providers/accounts/store.js";
import {
  connectedCounts,
  requireAddableProvider,
  requireStoredMemoryAccount,
} from "../../memory-providers/accounts/views.js";
import { agentHasLocalResourcePrincipal } from "../policy/local-resource-principal.js";
import { copyPlan, copyStart, copyStatus } from "./memory-accounts-copy.js";
import { listMembers, removeMember, setMember } from "./memory-accounts-members.js";
import { namesTitle, renamedNote, renameSpace } from "./memory-accounts-title.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

/** Fields that would carry a key's value, which the tool never takes. */
const RAW_KEY_FIELDS = ["apiKey", "api_key", "key", "token", "secret", "password", "value", "credential"];

const ACTIONS = [
  "list",
  "add",
  "spaces",
  "connect",
  "update",
  "use_automatically",
  "set_place",
  "test",
  "disconnect",
  "remove",
  "members",
  "set_member",
  "remove_member",
  "copy_plan",
  "copy_start",
  "copy_status",
] as const;
type Action = (typeof ACTIONS)[number];

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function text(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
  return withLoopbackGateway((client: LoopbackGatewayClient) => client.request<T>(method, params));
}

export type MemoryAccountsToolContext = {
  agentId?: unknown;
  sessionKey?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

/** `add`: the key is checked for where it may go before the account is added with it. */
async function addAccount(agentId: string, params: Record<string, unknown>) {
  const provider = requireAddableProvider(params.provider);
  const url = normaliseFoldEndpoint(params.url);
  const controlUrl = text(params, "controlUrl") ? normaliseFoldEndpoint(params.controlUrl) : undefined;
  // Where an account's writes go is the operator's to change: an agent adding an account again
  // keeps its control address, since the account's key goes there too.
  const existing = findStoredMemoryAccount(provider.id, url);
  if (existing && controlUrl && controlUrl !== existing.controlUrl) {
    return err(
      "control_address_kept",
      `Refused: ${existing.name} already has its control address, and only the operator changes it, on the Memory Accounts page. Add it again without controlUrl. Nothing was changed.`,
    );
  }
  const ref = params.credentialRef === undefined ? undefined : parseFoldSourceCredentialRef(params.credentialRef);
  if (ref) {
    const { readFoldSourceCredentialItem } = await import("../../knowledge/fold-source-credentials.js");
    const item = await readFoldSourceCredentialItem(ref);
    const problem = agentKeyProblem({ agentId, provider: provider.id, url, ref, item, now: Date.now() });
    if (problem) {
      return err("key_not_for_this_account", `Refused: ${problem}. Nothing was added.`);
    }
  }
  const added = await rpc<{ account: Record<string, unknown>; spaces: unknown[]; leftOnOldKey?: unknown[] }>(
    "memory_accounts.add",
    {
      provider: provider.id,
      url,
      ...(ref ? { credentialRef: ref } : {}),
      ...(controlUrl ? { controlUrl } : {}),
    },
  );
  const connect =
    added.account.place === "automatic"
      ? "Connect the spaces the operator names with action=connect."
      : "Connect the spaces the operator names with action=connect. The account is used only when a search or a save names it until the operator says yes: offer action=use_automatically, which asks on a card.";
  // A memory the key did not reach still searches with the key it had: the operator hears which, with its step.
  const left =
    (added.leftOnOldKey?.length ?? 0) > 0
      ? "The account's key did not reach every memory connected from it: tell the operator each one in leftOnOldKey and its step. "
      : "";
  return ok({ ...added, next: `${left}${connect}` });
}

/** The fields of `update` that change a connected memory's places or a project's setting for it. */
const CONNECTION_FIELDS = [
  "projects",
  "everyProject",
  "access",
  "confirmGlobalWrite",
  "project",
  "searchMode",
  "passOn",
  "inheritedAccess",
] as const;

/**
 * `update`: a connected memory's places and settings through the pages'
 * method, and with `title`, any memory space's title through the rename's;
 * the places are changed first, so a refused one renames nothing.
 */
async function update(agentId: string, params: Record<string, unknown>) {
  const changesConnection = CONNECTION_FIELDS.some((field) => params[field] !== undefined);
  let memory: unknown;
  if (changesConnection || !namesTitle(params)) {
    memory = await rpc("memory_accounts.update_connection", {
      source: params.source,
      ...Object.fromEntries(CONNECTION_FIELDS.map((field) => [field, params[field]])),
    });
  }
  if (!namesTitle(params)) {
    return ok(memory as Record<string, unknown>);
  }
  const renamed = await renameSpace(agentId, params.source, params.title);
  if (!renamed.ok) {
    return err(renamed.code, renamed.message);
  }
  return ok({
    ...(memory ? (memory as Record<string, unknown>) : {}),
    space: renamed.space,
    note: renamedNote(renamed),
  });
}

/** `connect`: with `title`, the space is called that here, as `update` with `title` sets it. */
async function connect(agentId: string, params: Record<string, unknown>) {
  const connected = await rpc<{ memory: { id: string } }>("memory_accounts.connect", {
    account: params.account,
    space: params.space,
    projects: params.projects,
    everyProject: params.everyProject,
    access: params.access,
    confirmGlobalWrite: params.confirmGlobalWrite,
  });
  if (typeof params.title !== "string" || !params.title.trim()) {
    return ok(connected);
  }
  const renamed = await renameSpace(agentId, connected.memory.id, params.title);
  return renamed.ok
    ? ok({ ...connected, space: renamed.space, note: renamedNote(renamed) })
    : ok({ ...connected, note: `Connected, but not renamed: ${renamed.message}` });
}

/** `use_automatically`: a use that can bill asks on a card; nothing changes before Allow. */
async function useAutomatically(ctx: MemoryAccountsToolContext, agentId: string, params: Record<string, unknown>) {
  const account = requireStoredMemoryAccount(params.account);
  const provider = requireAddableProvider(account.provider);
  if (account.place === "automatic" && account.confirmed) {
    return ok({ account: account.id, place: "automatic", note: `${account.name} is already used automatically.` });
  }
  if (!phraseCanBill(provider.added.bills)) {
    const set = await rpc("memory_accounts.set_place", { id: account.id, place: "automatic", confirm: true });
    return ok({
      ...(set as Record<string, unknown>),
      note: `${account.name} bills nothing, so it is used automatically now.`,
    });
  }
  const change = memoryPlaceChange(account, provider, connectedCounts().get(account.id) ?? 0);
  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
  const asking = await askForAccess({
    requesterId: agentId,
    change,
    // The terms first, so the reason's length limit never cuts them off the card.
    reason: `${change.uses} ${change.sends} ${text(params, "reason") ?? `Finishing the setup of ${account.name}, as you asked.`}`,
    sessionKey,
    operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey, agentId },
  });
  if (!asking.ok) {
    return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
  }
  return ok({
    account: account.id,
    asked: true,
    pending: true,
    requestId: asking.requestId,
    question: asking.question,
    ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
    note: `${asking.message} The card shows what ${account.name} is then used for, how it bills and what leaves this instance, with Allow and Not now. Nothing changes until they answer.`,
  });
}

async function run(action: Action, ctx: MemoryAccountsToolContext, agentId: string, params: Record<string, unknown>) {
  switch (action) {
    case "list":
      return ok(await rpc("memory_accounts.list", {}));
    case "add":
      return await addAccount(agentId, params);
    case "spaces":
      return ok(await rpc("memory_accounts.spaces", { id: params.account }));
    case "connect":
      return await connect(agentId, params);
    case "update":
      return await update(agentId, params);
    case "use_automatically":
      return await useAutomatically(ctx, agentId, params);
    case "set_place":
      if (params.place !== "when-picked") {
        return err(
          "place_up_asks",
          "Using an account automatically is the operator's yes on a card: use action=use_automatically. set_place only moves an account down, to when-picked.",
        );
      }
      return ok(await rpc("memory_accounts.set_place", { id: params.account, place: "when-picked" }));
    case "test": {
      const account = requireStoredMemoryAccount(params.account);
      return ok(await rpc("providers.testAccount", { provider: account.provider, account: account.id }));
    }
    case "disconnect":
      return ok(await rpc("memory_accounts.disconnect", { source: params.source }));
    case "remove":
      return ok(await rpc("memory_accounts.remove", { id: params.account }));
    case "members":
      return await listMembers(params);
    case "set_member":
      return await setMember(
        {
          agentId,
          ...(typeof ctx.sessionKey === "string" ? { sessionKey: ctx.sessionKey } : {}),
          ...(ctx.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
        },
        params,
      );
    case "remove_member":
      return await removeMember(params);
    case "copy_plan":
      return await copyPlan(params);
    case "copy_start":
      return await copyStart(
        {
          agentId,
          ...(typeof ctx.sessionKey === "string" ? { sessionKey: ctx.sessionKey } : {}),
          ...(ctx.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
        },
        params,
      );
    case "copy_status":
      return copyStatus(params);
  }
}

export function createMemoryAccountsTool(ctx: MemoryAccountsToolContext = {}) {
  const agentId = typeof ctx.agentId === "string" ? ctx.agentId.trim() : "";
  return {
    name: "memory_accounts",
    label: "Memory accounts",
    ownerOnly: true,
    description:
      "Add a memory account (Fold, or a Fold Community server the operator runs) and connect its spaces to projects, through the same runtime methods as the Memory Accounts and Memories pages. " +
      "The key comes from the Vault by reference (credentialRef): ask the operator for it with a secret field in a form card and use the reference within half an hour; a raw key, or a Vault item not typed for this, is refused. " +
      "action=list: accounts (with place: automatic, or when-picked), the providers an account can be added for, connected memories (each with its level held, who pays, and any other source that doubles it), and connectAgain: memories kept with their places but used by nothing until they are connected again (after a full restore, or when their account went), each with its step. " +
      "action=add (provider, url: the server's or Fold's query address, credentialRef, controlUrl for Fold's writes): lists what the key reaches before keeping anything, so a wrong key keeps nothing and Fold's reason comes back. " +
      "action=spaces (account): each space with the level held, who pays, whether it is connected here, and the repository (owner, repo, branch) a Fold Community project indexes. " +
      "action=connect (account, space: its id, projects: project ids, or everyProject: true; access: use or update where the provider takes saves or the space is a repository; title: a local title, as update sets one). A space already reached here another way is refused with the one step that clears it: take that step, then connect. Connecting a connectAgain memory with no projects or everyProject keeps the places it had. A Fold Community project that indexes a git repository connects as a repository space (kind repository): searched only when named in each project it joins, until update with project and searchMode: auto switches one, and saved to by its writers with the repository-memory skill. " +
      "action=update (source, projects, everyProject, access; and with project, searchMode, passOn or inheritedAccess, that project's knowledge setting for it, the Knowledge page's search and pass-on controls). A connected memory's places and settings change only here and on the pages: context_connections refuses them. Use and update in every project needs confirmGlobalWrite: true, the operator's own ask. action=use_automatically (account, reason: one sentence): an account that can bill asks the operator on a card in this chat, showing what it is used for, how it bills and what leaves the instance, and nothing changes until Allow; never move it up any other way. " +
      "action=set_place (account, place: when-picked) moves one down, which is yours to do; say you did. action=test (account): lists what the key reaches, as Test on the Memory Accounts page. action=disconnect (source): nothing at the provider is deleted. action=remove (account). " +
      "RENAME any memory space, the Memories page's rename: action=update with source (its id, its ref, or one of the instance's own by slug) and title, shown here instead of its provider's title; \"\" or null goes back to the provider's (one of the instance's own takes its title from its README's first heading, cleared to its slug). A description is never set here: it stays the provider's, so to change one, edit the Fold project's description, or the repository's engram/README.md. " +
      "MEMBERS of a space its provider shares itself (Fold), by source (a connected memory) or account and space: action=members lists who holds it at what level; action=set_member (person: a 1p id, email, team or organisation: true; level: Viewer, Contributor, Editor or Admin; reason) gives or raises a level only after the operator's Allow on a card, which says who pays, and moves a level down at once; action=remove_member takes every grant away at once. Report a change you made without a card. Sharing is usually done on the space's Members tab in Fold; a person not in the organisation is invited in 1p's console first; the account's holder must be the space's Admin. " +
      "MIGRATE A MEMORY SPACE to another provider (the memory-migration skill has the steps), by space (a Memory Space's slug) and account (one that takes a copy): action=copy_plan says what would go, its size, what stays behind and why, and where it lands (a new space, the one an unfinished copy was filling, or target: one of the account's spaces), sending nothing. action=copy_start (projects or everyProject: where the new space is used, usually the original's; target; fresh: true for a new space even after an unfinished copy; reason) puts it to the operator on a card in this chat, and nothing leaves before Allow; the end, or a restart that cut it off, is reported back into this chat. A target another source already reaches here is refused before anything is sent. action=copy_status (space) follows it: sent, skipped (already there), received, refused with the provider's reason. Starting again picks up where it stopped. The new space is connected and used by itself; the original is unchanged. " +
      "A repository or documents only searched, never saved to, can stay a plain Fold source (fold_sources); one project is reached one way only. Main and owner only.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS], description: "What to do. Defaults to list." },
        provider: { type: "string", description: "add: the provider's id, as action=list's providers give it." },
        url: {
          type: "string",
          description: "add: the server's address, or Fold's query address. HTTPS, except localhost.",
        },
        controlUrl: { type: "string", description: "add, Fold only: its control address, where writes go." },
        credentialRef: {
          type: "object",
          additionalProperties: false,
          required: ["source", "provider", "id"],
          properties: {
            source: { type: "string", const: "vault" },
            provider: { type: "string", const: "player-one" },
            id: { type: "string", minLength: 1, maxLength: 200 },
          },
          description: "add: the Vault reference of the key, from a form card's secret field.",
        },
        account: { type: "string", description: "The memory account's id, from action=list." },
        space: {
          type: "string",
          description:
            "connect, members, set_member, remove_member: the space's id at the provider. copy_plan, copy_start, copy_status: the Memory Space's slug.",
        },
        title: {
          type: ["string", "null"],
          description:
            "update, connect: a local title shown here instead of the provider's. update: \"\" or null goes back to the provider's.",
        },
        projects: {
          type: "array",
          items: { type: "string" },
          description: "connect, update, copy_start: project ids.",
        },
        everyProject: { type: "boolean", description: "connect, update, copy_start: every project uses it." },
        access: { type: "string", enum: ["use", "update"], description: "connect, update: use, or use and update." },
        confirmGlobalWrite: {
          type: "boolean",
          description:
            "connect, update: true only when the operator asked for use and update in every project, where every agent can then save to it.",
        },
        source: {
          type: "string",
          description:
            "update, disconnect, members, set_member, remove_member: the connected memory's id (its source id is read the same). update with title alone: any memory space, by its id, its ref, or one of the instance's own by slug.",
        },
        project: {
          type: "string",
          description:
            "update: the project whose knowledge setting for the memory searchMode, passOn or inheritedAccess changes.",
        },
        searchMode: {
          type: "string",
          enum: ["auto", "named"],
          description: "update, with project: searched by every search there (auto), or only when a call names it.",
        },
        passOn: { type: "boolean", description: "update, with project: whether its sub-projects get it." },
        inheritedAccess: {
          type: "string",
          enum: ["use", "manage", "none"],
          description: "update, with project: its own access to the memory it gets from a project above.",
        },
        place: { type: "string", enum: ["when-picked"], description: "set_place: only down, to when-picked." },
        reason: {
          type: "string",
          description: "use_automatically, set_member, copy_start: why, one sentence for the card.",
        },
        person: { type: "string", description: "set_member, remove_member: the person's 1p id." },
        email: { type: "string", description: "set_member: the email the organisation lists for them." },
        team: { type: "string", description: "set_member, remove_member: the team's id on 1p." },
        organisation: { type: "boolean", description: "set_member, remove_member: everyone in the organisation." },
        level: { type: "string", description: "set_member: Viewer, Contributor, Editor or Admin." },
        target: {
          type: "string",
          description:
            "copy_plan, copy_start: a space at the provider to copy into. Left out: the space a copy that did not finish was filling, else a new one.",
        },
        fresh: {
          type: "boolean",
          description:
            "copy_plan, copy_start: true plans and makes a new space even when a copy that did not finish could be picked up.",
        },
      },
      required: [],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      if (!agentId) {
        return err("caller_identity_required", "A caller agent identity is required.");
      }
      if (!agentHasLocalResourcePrincipal(agentId)) {
        return err(
          "sandboxed_agent",
          "A sandboxed agent does not manage memory accounts. Ask the operator's main agent.",
        );
      }
      const found = RAW_KEY_FIELDS.find((field) => params[field] !== undefined);
      if (found) {
        return err(
          "raw_credential_rejected",
          `Refused: a key is never passed as ${found}. Give credentialRef, the Vault reference from a form card's secret field. Nothing was added.`,
        );
      }
      const action = (typeof params.action === "string" ? params.action : "list") as Action;
      if (!ACTIONS.includes(action)) {
        return err("invalid_action", `action is one of ${ACTIONS.join(", ")}.`);
      }
      try {
        return await run(action, ctx, agentId, params);
      } catch (error) {
        if (error instanceof FoldSourcesError) {
          return err(error.code, error.message);
        }
        return err("memory_accounts_failed", error instanceof Error ? error.message : String(error));
      }
    },
  };
}
