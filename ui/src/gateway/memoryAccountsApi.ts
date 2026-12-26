import { useCallback, useContext } from "react";
import { QueryClientContext, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GatewayClient } from "@/gateway/client";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import type { VaultRef } from "@/gateway/vaultApi";
import type { BillingPhrase } from "@/lib/billingPhrase";

/**
 * The runtime's `memory_accounts.*` methods: the Accounts page's Memory group,
 * adding a memory account, and the memories connected from one, which the
 * Memories page shows beside the instance's own Memory Spaces
 * (private-repo/1p/plans/memory-space-providers, section 03). Every fact
 * here is the runtime's answer: what a provider declares, how an account
 * bills and where it runs. The page draws them and works none of them out.
 */

export type MemoryProviderId = "instance-index" | "fold-community" | "fold-cloud";
export type AddedMemoryProviderId = Exclude<MemoryProviderId, "instance-index">;
export type MemoryAccountPlace = "automatic" | "when-picked";
export type MemoryAccess = "use" | "update";

/** What a provider can do at all (the runtime's `declares`), read by a page that offers an action only where the part is there. */
export type MemoryProviderDeclares = {
  serves: ReadonlyArray<"notes" | "chats" | "files">;
  hitOpens: "file-lines" | "whole-item" | "chat-message";
  dateFilter: boolean;
  sleep: "instance" | "provider" | "none";
  sharesWith: readonly string[];
  copiesOut: boolean;
  copiesIn: boolean;
  meters: readonly string[];
};

/** A level an account holds on a space, weakest first; `lib/memory-space-level.ts` words them. */
export type MemorySpaceLevel = "read" | "contribute" | "edit" | "admin";
/** Who pays for what is done in a space: the operator's own organisation, or someone else. */
export type MemorySpacePayer = "you" | "other";
/** Why a connected memory is used by itself, or that it waits for a pick. */
export type MemoryUse = "account" | "migrated" | "paid-by-other" | "when-picked";

/** The git repository a Fold Community project indexes, which makes it a repository space; `branch` is null where the server named none the runtime reads. */
export type MemoryRepository = { owner: string; repo: string; branch: string | null };

/** Another source here that reaches the same space. */
export type SpaceTwin = {
  sourceId: string;
  name: string;
  ref: string;
  /** Added by hand or by an agent, rather than found on an endpoint this instance runs. */
  manual: boolean;
  /** The memory account it was connected from, when it is a connected memory. */
  account?: { id: string; name: string };
};

type AccountFacts = {
  runs: "instance" | "outside";
  bills: BillingPhrase;
  /** The provider takes saves into these memories. */
  takesSaves: boolean;
  /** Agents can save to them from Player One now; false where that is still to come (Fold). */
  savesFromAgents: boolean;
};

export type MemoryAccount = AccountFacts & {
  id: string;
  provider: MemoryProviderId;
  providerName: string;
  name: string;
  own: boolean;
  host?: string;
  place: MemoryAccountPlace;
  stepOpen: boolean;
  connected: number;
  connectsSpaces: boolean;
  declares: MemoryProviderDeclares;
  /** The server is one the operator runs. */
  selfRun: boolean;
};

export type MemoryProviderChoice = AccountFacts & {
  id: AddedMemoryProviderId;
  name: string;
  description: string;
  connect: "address-and-key" | "token";
  selfRun: boolean;
  declares: MemoryProviderDeclares;
};

export type ConnectedMemory = AccountFacts & {
  /** The space's registry id, the id its project links name it by. */
  id: string;
  /** A fold space or plain project, or a repository space, whose writers file their own notes in its repository. */
  kind?: "connected" | "repository";
  /** The repository and branch a repository space indexes. */
  repository?: MemoryRepository;
  /** Its provider's index record; the memory accounts' calls take this or the registry id. */
  sourceId: string;
  ref: string;
  name: string;
  /** `local` when its name is a title set on this instance over its provider's. */
  titleFrom?: "local";
  /** Its provider's own title, while a local one is shown. */
  providerTitle?: string;
  space: string;
  account: { id: string; name: string; place: MemoryAccountPlace; stepOpen: boolean };
  provider: AddedMemoryProviderId;
  providerName: string;
  host: string;
  projectIds: string[];
  everyProject: boolean;
  access: MemoryAccess;
  declares: MemoryProviderDeclares;
  selfRun: boolean;
  /** What the account held on the space when it was connected. Absent where the provider says neither. */
  held?: { level?: MemorySpaceLevel; levelLabel?: string; payer?: MemorySpacePayer; owner?: string };
  use: MemoryUse;
  /** Other sources here that reach the same space, each with the one step that removes it. */
  doubledBy?: Array<SpaceTwin & { step: string }>;
};

export type SpaceReachedHere = SpaceTwin & ({ refusal: string } | { connectAgain: string });

export type AccountSpace = {
  id: string;
  title: string;
  summary: string;
  access?: string;
  owner?: string;
  level?: MemorySpaceLevel;
  payer?: MemorySpacePayer;
  /** The git repository a Fold Community project indexes: connecting it makes a repository space. */
  repository?: MemoryRepository;
  /** The sources here that reach it already: absent when none does. Each carries what connecting the space from the account would answer: the refusal, which names what is in the way and the one step that removes it, or, for the account's own memory, that connecting it again is allowed. */
  connectedHere?: SpaceReachedHere[];
  /** Where a memory already kept here for the space is used: `connectAgain` keeps these, each at its access. */
  keeps?: { projectIds: string[]; everyProject: boolean };
};

/** A file a copy leaves behind or that the provider refused, with the reason in the runtime's words. */
export type CopyNote = { path: string; why: string };

/** `interrupted`: the instance restarted while the copy ran; starting again picks up where it stopped. */
export type CopyState = "running" | "done" | "failed" | "interrupted";

/**
 * A copy as it stands (`memory_accounts.copy_status`). The page only reads it: a copy is started by main, on the
 * operator's card in the chat Copy to opens (the `memory_accounts` tool's `copy_start`).
 */
export type CopyProgress = {
  id: string;
  space: string;
  account: string;
  state: CopyState;
  /** The space at the provider the files go to, once it is known. */
  target?: string;
  sent: number;
  /** Files already there with the same bytes, which a copy that picks up does not send again. */
  skipped: number;
  /** Files the provider holds with the same bytes, counted after the copy. */
  received: number;
  total: number;
  refused: CopyNote[];
  left: CopyNote[];
  /** The connected memory made for the new space, once the copy is done. */
  sourceId?: string;
  error?: string;
  startedAt: number;
  /** The chat whose card started it, which its end is reported to. */
  reportTo?: string;
};

/**
 * A memory kept with its places but used by nothing until it is connected again from its account:
 * restored from a full backup (its index record stays with the instance it came from), or kept when
 * its account went. Connecting it again from the account keeps the places it had.
 */
export type ConnectAgainMemory = {
  id: string;
  name: string;
  /** The space's id at the provider. */
  space: string;
  provider: AddedMemoryProviderId;
  providerName: string;
  /** The account it is connected again from, when that account is here. */
  account: { id: string; name: string } | null;
  reason: "not_connected_here" | "account_missing";
  /** What to do, in the runtime's words. */
  step: string;
  projectIds: string[];
  everyProject: boolean;
};

/**
 * A memory connected from an account that the account's key did not reach when it was added again: it still
 * searches with the key it had, until it is moved. `code` says why, and so which step moves it;
 * `memory_index_record_not_here` means it has no record of its own at the account's address, and only connecting
 * it again moves it. `message` is the step in the agent's words, naming the call that takes it.
 */
export type MemoryLeftOnOldKey = {
  /** The memory's registry id, the `id` of its row in the list's `memories`. */
  id: string;
  title: string;
  sourceId: string;
  code: string;
  message: string;
};

export type MemoryAccountsAnswer = {
  accounts: MemoryAccount[];
  providers: MemoryProviderChoice[];
  memories: ConnectedMemory[];
  /** Absent from a runtime that lists none. */
  connectAgain?: ConnectAgainMemory[];
};

export class MemoryAccountsError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "MemoryAccountsError";
  }
}

async function call<T>(gateway: GatewayClient, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await gateway.request(method, params);
  if (response.ok && response.payload !== undefined) return response.payload as T;
  const payload = response.payload as { message?: unknown; error?: unknown } | undefined;
  throw new MemoryAccountsError(
    (typeof payload?.message === "string" ? payload.message : undefined) ?? response.error?.message ?? `${method} failed`,
    typeof payload?.error === "string" ? payload.error : undefined,
  );
}

export const memoryAccountsApi = {
  list: (gateway: GatewayClient) => call<MemoryAccountsAnswer>(gateway, "memory_accounts.list"),
  add: (
    gateway: GatewayClient,
    request: { provider: AddedMemoryProviderId; url: string; credentialRef?: VaultRef; controlUrl?: string },
  ) =>
    call<{ account: MemoryAccount; spaces: AccountSpace[]; leftOnOldKey?: MemoryLeftOnOldKey[] }>(
      gateway,
      "memory_accounts.add",
      request,
    ),
  setPlace: (gateway: GatewayClient, request: { id: string; place: MemoryAccountPlace; confirm?: boolean }) =>
    call<{ account: MemoryAccount }>(gateway, "memory_accounts.set_place", request),
  remove: (gateway: GatewayClient, id: string) =>
    call<{ removed: string; disconnected: string[] }>(gateway, "memory_accounts.remove", { id }),
  spaces: (gateway: GatewayClient, id: string) =>
    call<{ spaces: AccountSpace[] }>(gateway, "memory_accounts.spaces", { id }),
  connect: (
    gateway: GatewayClient,
    request: {
      account: string;
      space: string;
      title?: string;
      projects: string[];
      everyProject: boolean;
      access: MemoryAccess;
      /** The operator's yes to use and update in every project, where every agent can then save to it. */
      confirmGlobalWrite?: boolean;
    },
  ) => call<{ memory: ConnectedMemory }>(gateway, "memory_accounts.connect", request),
  /** Connects a kept memory again from its account; naming no places, it keeps the places it had. */
  connectAgain: (gateway: GatewayClient, memory: { account: string; space: string }) =>
    call<{ memory: ConnectedMemory }>(gateway, "memory_accounts.connect", memory),
  updateConnection: (
    gateway: GatewayClient,
    request: {
      source: string;
      projects?: string[];
      everyProject?: boolean;
      access?: MemoryAccess;
      confirmGlobalWrite?: boolean;
    },
  ) => call<{ memory: ConnectedMemory }>(gateway, "memory_accounts.update_connection", request),
  disconnect: (gateway: GatewayClient, source: string) =>
    call<{ disconnected: string }>(gateway, "memory_accounts.disconnect", { source }),
  /** The latest copy of a Memory Space, null when it was never copied. */
  copyStatus: (gateway: GatewayClient, space: string) =>
    call<{ copy: CopyProgress | null }>(gateway, "memory_accounts.copy_status", { space }),
};

const KEY = ["memory-accounts"] as const;

/** The memory accounts, the providers an account can be added for and the connected memories, kept fresh. */
export function useMemoryAccounts() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const queryClient = useQueryClient();
  const refresh = useCallback(() => queryClient.invalidateQueries({ queryKey: KEY }), [queryClient]);
  useOrchestrationEvents(
    useCallback(
      (event) => {
        // A connection made or changed anywhere moves what the Memories page shows.
        if (event.type === "context_connections.updated") void refresh();
      },
      [refresh],
    ),
  );
  const query = useQuery({
    queryKey: KEY,
    queryFn: () => memoryAccountsApi.list(gateway),
    enabled: status === "connected",
    staleTime: 5_000,
    retry: 1,
  });
  return { ...query, refresh };
}

/**
 * Reads the memory accounts again wherever they are shown, after an account
 * is added or its last step answered. The Add an account dialog also opens
 * outside the app's query client (a setup gate, a gallery), where there is
 * nothing to refresh.
 */
export function useRefreshMemoryAccounts(): () => void {
  const queryClient = useContext(QueryClientContext);
  return useCallback(() => void queryClient?.invalidateQueries({ queryKey: KEY }), [queryClient]);
}
