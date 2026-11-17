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
  sourceId: string;
  ref: string;
  name: string;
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

export type AccountSpace = {
  id: string;
  title: string;
  summary: string;
  access?: string;
  owner?: string;
  level?: MemorySpaceLevel;
  payer?: MemorySpacePayer;
  /** The sources here that reach it already: absent when none does. Each carries the refusal connecting the space would answer with, which names it and the one step that removes it. */
  connectedHere?: Array<SpaceTwin & { refusal: string }>;
};

/** A file a copy leaves behind or that the provider refused, with the reason in the runtime's words. */
export type CopyNote = { path: string; why: string };

/**
 * Where a copy's files go. `new`: a space made for them, named from the Memory Space's Readme. `resume`: the space a copy
 * that did not finish was filling. `existing`: one of the account's spaces the caller named, echoed back.
 */
export type CopyTarget =
  | { kind: "new"; title: string; purpose: string }
  | { kind: "resume"; space: string }
  | { kind: "existing"; space: string };

/** What a copy would do, before anything leaves (`memory_accounts.copy_plan`): nothing is sent or made. */
export type CopyPlan = {
  /** The Memory Space's slug and its name. */
  space: string;
  title: string;
  purpose: string;
  /** The memory account the files go to, and the provider's name. */
  account: string;
  to: string;
  /** What leaves the instance: the files, and their size in bytes. */
  files: number;
  bytes: number;
  /** What stays behind, with why. */
  left: CopyNote[];
  /** What Start fills when no `target` is passed. */
  target: CopyTarget;
};

/** `interrupted`: the instance restarted while the copy ran; starting again picks up where it stopped. */
export type CopyState = "running" | "done" | "failed" | "interrupted";

/** A copy as it stands (`memory_accounts.copy_status`, and `copy_start`'s answer). */
export type CopyProgress = {
  id: string;
  space: string;
  account: string;
  state: CopyState;
  /** The space at the provider the files go to, once it is known. */
  target?: string;
  sent: number;
  /** Files the provider holds with the same bytes, counted after the copy. */
  received: number;
  total: number;
  refused: CopyNote[];
  left: CopyNote[];
  /** The connected memory made for the new space, once the copy is done. */
  sourceId?: string;
  error?: string;
  startedAt: number;
};

export type MemoryAccountsAnswer = {
  accounts: MemoryAccount[];
  providers: MemoryProviderChoice[];
  memories: ConnectedMemory[];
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
  ) => call<{ account: MemoryAccount; spaces: AccountSpace[] }>(gateway, "memory_accounts.add", request),
  setPlace: (gateway: GatewayClient, request: { id: string; place: MemoryAccountPlace; confirm?: boolean }) =>
    call<{ account: MemoryAccount }>(gateway, "memory_accounts.set_place", request),
  remove: (gateway: GatewayClient, id: string) =>
    call<{ removed: string; disconnected: string[] }>(gateway, "memory_accounts.remove", { id }),
  spaces: (gateway: GatewayClient, id: string) =>
    call<{ spaces: AccountSpace[] }>(gateway, "memory_accounts.spaces", { id }),
  connect: (
    gateway: GatewayClient,
    request: { account: string; space: string; title?: string; projects: string[]; everyProject: boolean; access: MemoryAccess },
  ) => call<{ memory: ConnectedMemory }>(gateway, "memory_accounts.connect", request),
  updateConnection: (
    gateway: GatewayClient,
    request: { source: string; projects?: string[]; everyProject?: boolean; access?: MemoryAccess },
  ) => call<{ memory: ConnectedMemory }>(gateway, "memory_accounts.update_connection", request),
  disconnect: (gateway: GatewayClient, source: string) =>
    call<{ disconnected: string }>(gateway, "memory_accounts.disconnect", { source }),
  /** What copying a Memory Space to an account would do. Sends nothing and makes nothing. */
  copyPlan: (gateway: GatewayClient, request: { space: string; account: string; target?: string }) =>
    call<{ plan: CopyPlan }>(gateway, "memory_accounts.copy_plan", request),
  /**
   * Starts the copy: the operator's yes, so only the operator's own call is taken. It fills exactly the `target` it is
   * given (the plan's, for `resume` or `existing`) and makes a new space when there is none.
   */
  copyStart: (
    gateway: GatewayClient,
    request: { space: string; account: string; target?: string; projects: string[]; everyProject: boolean },
  ) => call<{ copy: CopyProgress }>(gateway, "memory_accounts.copy_start", request),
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
