/**
 * `providers` action=connect_router (T-ed83194ae649): connect a CLIProxyAPI router that runs elsewhere with a client
 * key Arc makes itself, so nobody types one. Design: the router-key-connect design.
 *
 * 1. Refused for a sandboxed session. The management key is an item the owner already holds in this chat's project
 *    (`owner-held`, as `link_router_key` checks it), and the address is https or this computer.
 * 2. One confirm, naming the management key and the router's host: the management key goes there for the first time
 *    (Frank's "don't lock agents down; confirm instead").
 * 3. The gateway makes the key (48 hex characters) and stores it bound to this provider and this endpoint
 *    (`storeRouterMintedClientKey`). No agent and no project is granted use of it, so the asking agent can't read it
 *    or send it anywhere; the destination rule sends it to that endpoint alone.
 * 4. It is added to the router's client keys with the management key (`gateway/router-panel/client-key.ts`), the
 *    account is connected through `providers.connect`, and the management key is linked on the row.
 * 5. The same confirm names each unnamed account behind the router `a1`, `a2`… (A-1201-12,
 *    `agents/auth-profiles/adapter-naming.ts`), and says other apps using the router will see the names. A
 *    reconnect that asks no confirm names nothing: `name_router_accounts` asks its own.
 * A failure after the key is made undoes what came before it: the key leaves the router and the Vault. A naming run
 * that fails leaves the connection as it is and every account as it was.
 */

import { isOperatorDisableActive } from "../../canon/availability.js";
import { profileLabelSlug } from "../../canon/profile-label.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import {
  type addRotatedRouterClientKey,
  addRouterClientKey,
  removeRouterClientKey,
  routerManagementWriteRoot,
  verifyRouterClientKey,
} from "../../gateway/router-panel/client-key.js";
import {
  isCliProxyProviderRecord,
  normalizeRouterUpstreamRootUrl,
  readRouterPanelMeta,
} from "../../gateway/router-panel/config.js";
import { linkRouterManagementKey } from "../../gateway/router-panel/link.js";
import { rotateRouterMintedClientKeyInPlace } from "../../gateway/router-panel/rotate-client-key.js";
import {
  type RouterManagementKeyCheck,
  type RouterVaultReadResult,
  type RouterVaultValidationResult,
  validateRouterManagementKeyVaultItem,
} from "../../gateway/router-panel/vault-key.js";
import { issueOperatorRouterConnectToken } from "../../gateway/server-methods/operator-router-connect-approval.js";
import {
  buildCliProxyReplaceConfirmFacts,
  type RouterReplaceConfirmFacts,
} from "../../gateway/server-methods/providers-router-replace.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type {
  HostAppRouterConnectCode,
  HostAppRouterConnectResult,
  HostAppVaultRef,
} from "../../plugins/host-apps-bridge.js";
import { getSessionProjectId } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { generateVaultSecretValue } from "../../vault/generate.js";
import {
  discardProviderVaultCredential,
  findRouterMintedClientKeyRef,
  type readRouterMintedClientKey,
  type replaceRouterMintedClientKey,
  routerMintedClientKeyExists,
  type StoredProviderVaultCredential,
  storeRouterMintedClientKey,
} from "../../vault/provider-credentials.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import type { RouterNamingResult } from "../auth-profiles/adapter-naming.js";
import { deleteAuthProfile } from "../auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  type ToolCallConfirm,
  confirmReasonRequiredMessage,
  confirmRequiredMessage,
  toolCallConfirmOf,
} from "../confirm/call.js";
import { cleanConfirmReason } from "../confirm/reason.js";
import { recordConfirmedCall } from "../confirm/record.js";
import { consumeConfirmToken, issueConfirmToken, type ConfirmBinding, type ConfirmRefusal } from "../confirm/tokens.js";
import { normalizeCliProxyBaseUrl } from "../providers/cliproxy-wire.js";
import { refreshProviderDiscoveryNow } from "../providers/discovery-cache.js";
import { providerRowsOf } from "../providers/provider-switch.js";
import type { recordRouterKeyRotation } from "../providers/router-key-rotation.js";
import { deleteProvider, getProvider as getProviderDefault, type ProviderRecord } from "../providers/store.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { askOperatorToTurnOnAfterConnect, type TurnOnAfterConnectDeps } from "./provider-turn-on-card.js";
import {
  type VerifyRouterTurnConnectionParams,
  verifyRouterConnectionThroughTurnPath,
} from "./providers-connect-router.verify.js";
import { describeRouterReplaceSummary } from "./providers-router-replace.js";
import { type AccountUsedFor, connectedUsesNote, readUsedFor, stayedOffUsesNote } from "./providers-used-for.js";

export const CONNECT_ROUTER_CONFIRM_KIND = "providers:connect-router";

const log = createSubsystemLogger("agents/providers-connect-router");

const SANDBOXED = "providers action=connect_router is not available to a sandboxed session.";

export type ConnectRouterToolContext = {
  sessionKey: string;
  runId: string;
  agentId: string;
  sandboxed?: boolean;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

type Result = { status: string; [key: string]: unknown };

export type ConnectRouterDeps = {
  getProvider?: (id: string) => ProviderRecord | undefined;
  validate?: (itemId: string, check: RouterManagementKeyCheck) => Promise<RouterVaultValidationResult>;
  /** Test seam for the management-key read `client-key.ts` makes; this file never holds the value. */
  readManagementKey?: (itemId: string) => Promise<RouterVaultReadResult>;
  projectOf?: (sessionKey: string) => string;
  makeKey?: () => string;
  store?: typeof storeRouterMintedClientKey;
  readMintedKey?: typeof readRouterMintedClientKey;
  replaceStoredKey?: typeof replaceRouterMintedClientKey;
  mintedKeyExists?: (provider: string, label: string) => Promise<boolean>;
  discard?: (ref: StoredProviderVaultCredential["ref"]) => Promise<void>;
  addKey?: typeof addRouterClientKey;
  /** A rotation's first router write: the new key added beside the old one. */
  addRotatedKey?: typeof addRotatedRouterClientKey;
  removeKey?: typeof removeRouterClientKey;
  /** The router's own answer to the new key (`GET /v1/models`), before Arc is switched over to it. */
  verifyKey?: typeof verifyRouterClientKey;
  /** Where the send paths learn a rotation (`agents/providers/router-key-rotation.ts`). */
  recordRotation?: typeof recordRouterKeyRotation;
  /** `providers.connect` through the loopback gateway; resolves with the account's profile id. */
  connect?: (request: Record<string, unknown>) => Promise<RouterConnected>;
  /** Drop the frozen auth snapshot in this process and flush model/auth caches through the loopback gateway. */
  flushCaches?: () => Promise<void>;
  /** Live turn-path verification (`GET /v1/models` with the resolved turn address and key) before saying Connected. */
  verifyLive?: (params: VerifyRouterTurnConnectionParams) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** Rollback for `providers.connect` when the live turn-path check fails. */
  rollbackConnect?: (params: {
    provider: string;
    profileId: string;
    hadExistingProvider: boolean;
  }) => Promise<string | undefined>;
  link?: typeof linkRouterManagementKey;
  /** Non-blocking discovery refresh after `linkRouterManagementKey` succeeds (T-ca59d142d96f). */
  refreshDiscovery?: (provider: string) => Promise<void> | void;
  /** The naming run after a confirmed connect (A-1201-12). */
  nameAccounts?: (provider: string, params: { by: string }) => Promise<RouterNamingResult>;
  /** Read `Used for` rows for the connected/rotated profile so the reply aligns with `action=connect`. */
  readUsedFor?: (profileId: string) => Promise<AccountUsedFor | undefined>;
  /** Read existing CLIProxyAPI connection facts when replacing a non-minted connection on the same router. */
  readReplaceConfirm?: (params: {
    providerId: string;
    existing: ProviderRecord | undefined;
    nextBaseUrl?: string;
  }) => Promise<RouterReplaceConfirmFacts | undefined>;
  /** Approval card deps when a switched-off provider or account stays off after connect (tests). */
  turnOnCard?: TurnOnAfterConnectDeps;
  /** Read the auth profile store (tests) to check account disable state during in-place rotation. */
  readStore?: () => AuthProfileStore;
  now?: () => number;
};

/** What every naming confirm says, agent's and operator's alike (D-1201-router-accounts-named-at-connect). */
export const ROUTER_NAMING_CONFIRM_LINE =
  "use the management key to name each account behind the router that has no name yet: a1, a2, and so on, and any account added to the router later, until you unlink the key or the router moves. Other apps that use this router will see these names too: its model list will also show each model as a1/<model>, a2/<model>. Accounts that already have a name keep it, and the router still decides their order";

async function nameThroughRuntime(provider: string, params: { by: string }): Promise<RouterNamingResult> {
  const { nameAdapterAccounts } = await import("../auth-profiles/adapter-naming.js");
  return await nameAdapterAccounts(provider, { ...params, grantConsent: true });
}

/** One line on what a naming run did, for an agent's answer. */
export function describeRouterNaming(result: RouterNamingResult): string {
  if (!result.ok) {
    return `Naming the router's accounts did not finish: ${result.message}`;
  }
  const named = [...result.named, ...result.unverified];
  const parts = [
    named.length === 0
      ? "No account behind the router needed a name."
      : `Named ${named.length} account${named.length === 1 ? "" : "s"} behind the router (${named.map((n) => n.prefix).join(", ")}); each is now an account here, switched off for every use until it is offered.`,
  ];
  if (result.unverified.length > 0) {
    parts.push(`${result.unverified.map((n) => n.prefix).join(", ")} will show as accounts on the router's next read.`);
  }
  if (result.unknown.length > 0) {
    parts.push(
      `${result.unknown.length} account${result.unknown.length === 1 ? "" : "s"} were left as they are: the router lists no plain models for ${result.unknown.length === 1 ? "it" : "them"}, so Arc can't tell whether ${result.unknown.length === 1 ? "it has" : "they have"} a name.`,
    );
  }
  return parts.join(" ");
}

function err(code: string, message: string): Result {
  return { status: "error", error: code, message };
}

/** The Vault item's id from a native ref ({source:'vault', provider:'player-one', id}) or its bare id. */
function vaultItemIdOf(raw: unknown): string {
  if (typeof raw === "string") {
    return raw.trim();
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const ref = raw as Record<string, unknown>;
    if ((ref.source === undefined || ref.source === "vault") && typeof ref.id === "string") {
      return ref.id.trim();
    }
  }
  return "";
}

/** The account label as `providers.connect` stores it. */
const labelOf = profileLabelSlug;

type RouterConnected = {
  profileId?: string;
  chatHeldForTrial?: true;
  providerStayedOff?: boolean;
  accountStayedOff?: boolean;
};

async function connectThroughGateway(request: Record<string, unknown>): Promise<RouterConnected> {
  return await withLoopbackGateway(async (client) => {
    const answer = await client.request<RouterConnected>("providers.connect", request);
    await client.request("models.flushCaches", {}).catch(() => {});
    return answer ?? {};
  });
}

async function flushCachesThroughGateway(): Promise<void> {
  // The RPC raises SIGUSR2, which is handled on a later tick: drop the frozen auth snapshot here first, so the next
  // reader resolves the key from the Vault before this call returns (T-1206).
  clearRuntimeAuthProfileStoreSnapshots();
  await withLoopbackGateway(async (client) => {
    await client.request("models.flushCaches", {});
  }).catch(() => {});
}

async function readUsedForThroughGateway(profileId: string): Promise<AccountUsedFor | undefined> {
  try {
    return await withLoopbackGateway(async (client) => await readUsedFor(client, profileId));
  } catch {
    return undefined;
  }
}

function defaultRefreshDiscovery(provider: string): Promise<void> {
  return refreshProviderDiscoveryNow({ providerIds: [provider], force: true });
}

async function rollbackConnectThroughRuntime(params: {
  provider: string;
  profileId: string;
  hadExistingProvider: boolean;
}): Promise<string | undefined> {
  const problems: string[] = [];
  try {
    const removed = await deleteAuthProfile({
      profileId: params.profileId,
      agentDir: resolvePlayerOneCodingAgentDir(),
      // Created by this same call: nothing depends on it, so it is not recorded as a removal.
      removedBy: false,
    });
    if (removed.status === "store_unavailable") {
      problems.push("the auth profile store could not be updated");
    } else if (removed.status === "derived_unconfirmed") {
      problems.push("derived router profiles blocked rollback");
    }
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  if (!params.hadExistingProvider) {
    try {
      deleteProvider(params.provider);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  await withLoopbackGateway(async (client) => {
    await client.request("models.flushCaches", {});
  }).catch(() => {});
  return problems.length > 0 ? problems.join("; ") : undefined;
}

export async function executeConnectRouter(
  params: Record<string, unknown>,
  ctx: ConnectRouterToolContext,
  deps: ConnectRouterDeps = {},
): Promise<Result> {
  if (ctx.sandboxed) {
    return err("sandboxed", SANDBOXED);
  }
  const provider =
    typeof params.provider === "string" && params.provider.trim() ? params.provider.trim().toLowerCase() : "cliproxy";
  if (provider !== "cliproxy") {
    return err("invalid_params", "connect_router connects a CLIProxyAPI router: provider is cliproxy or left out.");
  }
  const managementItemId = vaultItemIdOf(params.managementKey);
  const rawBaseUrl = typeof params.baseUrl === "string" ? params.baseUrl.trim() : "";
  if (!managementItemId || !rawBaseUrl) {
    return err(
      "invalid_params",
      "connect_router needs `baseUrl`: the router's address, and `managementKey`: the Vault item holding its management key (its `ref` from oc_vault search, or its id).",
    );
  }
  // A query or fragment is refused rather than dropped: the address the confirm names is the one typed.
  const endpoint = /[?#]/u.test(rawBaseUrl) ? undefined : normalizeCliProxyBaseUrl(rawBaseUrl);
  const routerRoot = normalizeRouterUpstreamRootUrl(endpoint);
  const writeRoot = routerManagementWriteRoot(routerRoot);
  if (!endpoint || !routerRoot || !writeRoot) {
    return err(
      "invalid_params",
      "baseUrl must be an https:// router address (or http:// to this computer) with no credentials, query or fragment.",
    );
  }
  const label = labelOf(params.label);
  const getProvider = deps.getProvider ?? getProviderDefault;
  const existing = getProvider(provider);
  if (existing && !isCliProxyProviderRecord(existing)) {
    return err("not_router", `"${provider}" is connected, but not as a CLIProxyAPI router.`);
  }
  const rotate = params.rotate === true;
  if (rotate && !existing) {
    return err(
      "not_connected",
      `${provider} is not connected yet; run connect_router without rotate to connect it and make a client key.`,
    );
  }
  // Everything that can refuse is checked before the new router is touched (review-750 P2-1). connect_router never
  // moves an existing connection: that moves every account on the row, and is the operator's.
  const existingRoot = existing ? normalizeRouterUpstreamRootUrl(existing.baseUrl) : undefined;
  if (existing && existingRoot !== routerRoot) {
    return err(
      "router_elsewhere",
      `${provider} is already connected to the router at ${existingRoot ? new URL(existingRoot).host : "another address"}. Moving it to ${writeRoot.host} moves every account on it, which is the operator's (Admin → Accounts & Pools, the router's address). Once it is at the new address, run connect_router again with it: that makes a key for it.`,
    );
  }
  // One key per account (T-ca59d142d96f): checked before the management key is read (review-750 P3-1).
  const hasMintedKey = await (deps.mintedKeyExists ?? routerMintedClientKeyExists)(provider, label);
  if (!rotate && hasMintedKey) {
    return err(
      "refused",
      `Arc already made a client key for ${provider}:${label}; pass rotate: true to replace it in place, or disconnect that account first to make a new one.`,
    );
  }
  if (rotate && !hasMintedKey) {
    return err(
      "not_minted",
      `Arc has no minted client key for ${provider}:${label} to rotate; run connect_router without rotate to make one.`,
    );
  }
  const projectId = (deps.projectOf ?? getSessionProjectId)(ctx.sessionKey);
  const validated = await (deps.validate ?? ((id, check) => validateRouterManagementKeyVaultItem(id, {}, check)))(
    managementItemId,
    { mode: "owner-held", projectId, noProjectId: DEFAULT_PROJECT_ID },
  );
  if (!validated.ok) {
    return err(
      validated.code === "locked" || validated.code === "unavailable" ? "vault_unavailable" : "refused",
      validated.message,
    );
  }
  if (!validated.facts) {
    return err("vault_unavailable", "The Vault did not say what this item is, so it can't be confirmed.");
  }
  const host = writeRoot.host;
  // Replacing an existing non-minted CLIProxyAPI connection on the same router always requires an explicit
  // one-time confirm naming what it replaces (T-1212); only seamless rotation (`rotate: true`) skips it when unchanged.
  const replaceFacts =
    !rotate && existing
      ? await (deps.readReplaceConfirm ?? buildCliProxyReplaceConfirmFacts)({
          providerId: provider,
          existing,
          nextBaseUrl: endpoint,
        })
      : undefined;
  // Our own setup asks nothing more once the management key already goes to this router (design, section 6),
  // unless we are replacing an existing pasted-key connection on this router.
  const alreadyThere =
    existing !== undefined &&
    normalizeRouterUpstreamRootUrl(existing.baseUrl) === routerRoot &&
    readRouterPanelMeta(existing.meta)?.managementKeyVaultItemId === validated.item.id;
  const skipConfirm = alreadyThere && !replaceFacts;
  const verdict: Verdict = skipConfirm
    ? { ok: true, recordConfirmed: () => {} }
    : connectRouterConfirm({
        confirm: toolCallConfirmOf("providers", params),
        sessionKey: ctx.sessionKey,
        runId: ctx.runId,
        now: (deps.now ?? Date.now)(),
        facts: {
          provider,
          label,
          host,
          endpoint,
          itemId: validated.item.id,
          itemName: validated.item.name,
          itemKind: validated.facts.kind,
          sourceType: validated.facts.sourceType,
          ...(replaceFacts ? { replaceFacts } : {}),
          fingerprint: [
            validated.item.id,
            validated.facts.version,
            validated.facts.materialFingerprint,
            provider,
            label,
            routerRoot,
            ...(replaceFacts ? [replaceFacts.fingerprint] : []),
          ].join("\u0000"),
        },
      });
  if (!verdict.ok) {
    return err(verdict.error, verdict.message);
  }

  if (rotate) {
    return await rotateExistingRouterClientKey({
      provider,
      label,
      endpoint,
      routerRoot,
      host,
      projectId,
      managementItem: validated.item,
      verdict,
      ctx,
      deps,
      getProvider,
    });
  }

  return await mintAndConnectRouter({
    provider,
    label,
    endpoint,
    routerRoot,
    host,
    projectId,
    managementItem: validated.item,
    hadExistingProvider: existing !== undefined,
    alreadyThere,
    ...(replaceFacts ? { acknowledgeReplace: replaceFacts.fingerprint } : {}),
    actor: {
      requestedBy: ctx.agentId,
      by: `agent:${ctx.agentId}`,
      requestedFrom: ctx.sessionKey,
      requestedRunId: ctx.runId,
      sessionKey: ctx.sessionKey,
      agentId: ctx.agentId,
      ...(ctx.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
    },
    recordConfirmed: verdict.recordConfirmed,
    deps,
    getProvider,
  });
}

/**
 * Everything `connect_router` does once it may go ahead (its confirm answered, or the operator's own call): mint the
 * key, store it bound to this endpoint, add it to the router, connect, prove it live, link the management key and name
 * the accounts. Shared by the agent tool and `connectRouterAsOperator` (T-992c9b4b8aec): one copy of the steps and of
 * their undo.
 */
async function mintAndConnectRouter(params: {
  provider: string;
  label: string;
  endpoint: string;
  routerRoot: string;
  host: string;
  projectId: string | undefined;
  managementItem: { id: string; name: string };
  hadExistingProvider: boolean;
  alreadyThere: boolean;
  acknowledgeReplace?: string;
  /** `requestedBy` for `providers.connect`, and `by` for the link and the naming run. */
  actor: {
    requestedBy: string;
    by: string;
    requestedFrom?: string;
    requestedRunId?: string;
    sessionKey?: string;
    agentId?: string;
    operatorDeviceTurn?: OperatorDeviceTurn;
  };
  recordConfirmed: () => void;
  deps: ConnectRouterDeps;
  getProvider: (id: string) => ProviderRecord | undefined;
}): Promise<Result> {
  const { provider, label, endpoint, routerRoot, host, projectId, alreadyThere, actor, deps, getProvider } = params;
  const validated = { item: params.managementItem };
  const clientKey = (deps.makeKey ?? (() => generateVaultSecretValue({ length: 48, format: "hex" })))();
  let stored: StoredProviderVaultCredential;
  try {
    stored = await (deps.store ?? storeRouterMintedClientKey)({
      provider,
      label,
      value: clientKey,
      boundEndpoint: endpoint,
      projectId,
    });
  } catch (error) {
    return err("refused", error instanceof Error ? error.message : String(error));
  }
  const discardOnce = deps.discard ?? ((ref) => discardProviderVaultCredential(ref));
  const discard = async (ref: StoredProviderVaultCredential["ref"]): Promise<string | undefined> => {
    try {
      await discardOnce(ref);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  const routerParams = {
    provider,
    routerRoot,
    managementKeyItemId: validated.item.id,
    clientKey,
    ...(deps.readManagementKey ? { readManagementKey: deps.readManagementKey } : {}),
  };
  const added = await (deps.addKey ?? addRouterClientKey)(routerParams);
  if (!added.ok) {
    const left = await discard(stored.ref);
    return err(
      "router_refused",
      `Nothing was connected: ${added.message}.${left ? ` The key Arc made could not be taken out of the Vault (${left}); its item is ${stored.ref.id}.` : ""}`,
    );
  }
  let profileId: string;
  let chatHeldForTrial = false;
  let providerStayedOff = false;
  let accountStayedOff = false;
  try {
    const answer = await (deps.connect ?? connectThroughGateway)({
      provider: { id: provider, type: provider, baseUrl: endpoint, api: "openai-completions", discovery: true },
      credentialRef: stored.ref,
      ...(label !== "default" ? { profileLabel: label } : {}),
      ...(params.acknowledgeReplace ? { acknowledgeReplace: params.acknowledgeReplace } : {}),
      requestedBy: actor.requestedBy,
      ...(actor.requestedFrom ? { requestedFrom: actor.requestedFrom } : {}),
      ...(actor.requestedRunId ? { requestedRunId: actor.requestedRunId } : {}),
      // Every use that can bill stays off until the operator confirms the last step of adding it.
      holdBillingUses: true,
    });
    profileId = answer.profileId ?? `${provider}:${label}`;
    chatHeldForTrial = answer.chatHeldForTrial === true;
    providerStayedOff = answer.providerStayedOff === true;
    accountStayedOff = answer.accountStayedOff === true;
  } catch (error) {
    const removed = await (deps.removeKey ?? removeRouterClientKey)(routerParams);
    const left = await discard(stored.ref);
    const cleanup = [
      removed.ok
        ? "The key Arc made was taken off the router."
        : `The key Arc made could not be taken off the router (${removed.message}).`,
      left
        ? `It could not be taken out of the Vault (${left}); its item is ${stored.ref.id}.`
        : "It was taken out of the Vault.",
    ].join(" ");
    return err("connect_failed", `${error instanceof Error ? error.message : String(error)}. ${cleanup}`);
  }
  // Prove the connection is live before reporting Connected. When the provider or account stayed off,
  // verify the minted key directly against the router because turn-path resolution refuses off targets.
  const verified =
    providerStayedOff || accountStayedOff
      ? await (deps.verifyKey ?? verifyRouterClientKey)({ routerRoot, clientKey })
      : await (deps.verifyLive ?? verifyRouterConnectionThroughTurnPath)({
          provider,
          profileId,
          expectedRouterRoot: routerRoot,
        });
  if (!verified.ok) {
    const rollbackProblem = await (deps.rollbackConnect ?? rollbackConnectThroughRuntime)({
      provider,
      profileId,
      hadExistingProvider: params.hadExistingProvider,
    });
    const removed = await (deps.removeKey ?? removeRouterClientKey)(routerParams);
    const left = await discard(stored.ref);
    const cleanup = [
      rollbackProblem
        ? `The local connection could not be rolled back cleanly (${rollbackProblem}).`
        : "The local connection was rolled back.",
      removed.ok
        ? "The key Arc made was taken off the router."
        : `The key Arc made could not be taken off the router (${removed.message}).`,
      left
        ? `It could not be taken out of the Vault (${left}); its item is ${stored.ref.id}.`
        : "It was taken out of the Vault.",
    ].join(" ");
    return err("client_key_not_live", `Nothing was connected: ${verified.message}. ${cleanup}`);
  }
  // The account is connected and live: whatever happens to the management-key link, the confirm stands and is recorded.
  params.recordConfirmed();
  const record = getProvider(provider);
  let linkProblem: string | undefined;
  if (!record) {
    linkProblem = `${provider}'s connection was not found after it was connected`;
  } else if (readRouterPanelMeta(record.meta)?.managementKeyVaultItemId !== validated.item.id) {
    try {
      (deps.link ?? linkRouterManagementKey)({
        record,
        vaultItemId: validated.item.id,
        ...(!alreadyThere ? { grantNamingConsent: true } : {}),
        by: actor.by,
      });
    } catch (error) {
      linkProblem = error instanceof Error ? error.message : String(error);
    }
  }
  const linkedLine = linkProblem
    ? `The management key was not linked (${linkProblem}): link it with providers link_router_key.`
    : `${validated.item.name} is the router's management key.`;
  // Naming rides this call's confirm only; a reconnect that asked none names nothing.
  const naming =
    linkProblem || alreadyThere
      ? undefined
      : await (deps.nameAccounts ?? nameThroughRuntime)(provider, { by: actor.by }).catch(
          (error: unknown): RouterNamingResult => ({
            ok: false,
            code: "write_failed",
            message: error instanceof Error ? error.message : String(error),
          }),
        );
  const namingLine = naming
    ? ` ${describeRouterNaming(naming)}`
    : alreadyThere
      ? " Accounts behind the router that have no name yet stay read-only here: providers name_router_accounts names them (it asks first)."
      : "";
  // Trigger a non-blocking discovery refresh once the management key is linked so router accounts appear right away
  // instead of waiting out the 5-minute discovery TTL (T-ca59d142d96f / review-750 P3-2).
  if (!linkProblem) {
    void Promise.resolve((deps.refreshDiscovery ?? defaultRefreshDiscovery)(provider)).catch(() => {});
  }
  const usedFor = await (deps.readUsedFor ?? readUsedForThroughGateway)(profileId);
  const turnOnResult =
    (providerStayedOff || accountStayedOff) && actor.sessionKey !== undefined
      ? await askOperatorToTurnOnAfterConnect(
          {
            providerId: provider,
            profileId,
            providerStayedOff,
            accountStayedOff,
            savedKind: "key",
          },
          {
            sessionKey: actor.sessionKey,
            agentId: actor.agentId ?? "main",
            ...(actor.requestedRunId ? { runId: actor.requestedRunId } : {}),
            ...(actor.operatorDeviceTurn ? { operatorDeviceTurn: actor.operatorDeviceTurn } : {}),
            sandboxed: false,
          },
          deps.turnOnCard,
        )
      : undefined;
  const stayedOff = providerStayedOff || accountStayedOff;
  const usesText = stayedOff ? stayedOffUsesNote(usedFor) : connectedUsesNote(usedFor);
  const turnOnSuffix = turnOnResult ? ` ${turnOnResult.note}` : "";
  const note = stayedOff
    ? `Saved: Arc made a client key, added it to the router at ${host} and saved it as ${profileId}. That key goes only to ${endpoint}; nobody, you included, holds or sees it. ${linkedLine}${namingLine}${turnOnSuffix}${usesText ? ` ${usesText}` : ""}`
    : `Connected: Arc made a client key, added it to the router at ${host} and connected it as ${profileId}. That key goes only to ${endpoint}; nobody, you included, holds or sees it. ${linkedLine}${namingLine} ${usesText}${
        chatHeldForTrial
          ? ' Chat on it stays off for now, because switching it on ends the operator\'s Player One free trial: providers(action=use_for, profileId, kinds: ["chat"]) asks them on a card.'
          : ""
      }`;
  return {
    status: "ok",
    provider,
    profile: profileId,
    baseUrl: endpoint,
    managementKey: validated.item,
    managementKeyLinked: !linkProblem,
    clientKey: { ref: stored.ref, boundTo: endpoint },
    ...(usedFor ? { usedFor: usedFor.rows, stepOpen: usedFor.stepOpen } : {}),
    ...(naming ? { naming } : {}),
    ...(chatHeldForTrial ? { chatHeldForTrial } : {}),
    ...(providerStayedOff ? { providerStayedOff: true } : {}),
    ...(accountStayedOff ? { accountStayedOff: true } : {}),
    ...(turnOnResult?.ok
      ? { turnOnPending: true, turnOnApprovalId: turnOnResult.approvalId }
      : turnOnResult
        ? { turnOnCardError: turnOnResult.error }
        : {}),
    note,
  };
}

type RotateParams = {
  provider: string;
  label: string;
  endpoint: string;
  routerRoot: string;
  host: string;
  projectId: string;
  managementItem: { id: string; name: string };
  verdict: { ok: true; recordConfirmed: () => void };
  ctx: ConnectRouterToolContext;
  deps: ConnectRouterDeps;
  getProvider: (id: string) => ProviderRecord | undefined;
};

/**
 * One rotation per connection at a time, from minting the new key to removing the old one (T-1206): two at once would
 * each add a key, and the one recorded first would stay live on the router with nothing in Arc that knows it.
 */
async function rotateExistingRouterClientKey(params: RotateParams): Promise<Result> {
  const { provider, label, endpoint, routerRoot, host, projectId, managementItem, verdict, ctx, deps, getProvider } =
    params;
  const profileId = `${provider}:${label}`;
  const now = (deps.now ?? Date.now)();
  const providerRecord = getProvider(provider);
  const providerStayedOff =
    providerRecord?.enabled === false ||
    (deps.turnOnCard?.providerRows ?? providerRowsOf)(provider).some((row) => !row.enabled);
  const storeForCheck = (() => {
    try {
      return (
        deps.readStore ??
        deps.turnOnCard?.readStore ??
        (() => ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false }))
      )();
    } catch {
      return undefined;
    }
  })();
  const accountStayedOff = Boolean(
    storeForCheck && isOperatorDisableActive(storeForCheck.operatorDisabled?.[profileId], now),
  );
  const stayedOff = providerStayedOff || accountStayedOff;
  const rotated = await rotateRouterMintedClientKeyInPlace({
    provider,
    label,
    endpoint,
    routerRoot,
    managementKeyItemId: managementItem.id,
    projectId,
    ...(stayedOff ? { skipLiveTurnCheck: true } : {}),
    deps: {
      ...(deps.readManagementKey ? { readManagementKey: deps.readManagementKey } : {}),
      ...(deps.makeKey ? { makeKey: deps.makeKey } : {}),
      ...(deps.readMintedKey ? { readMintedKey: deps.readMintedKey } : {}),
      ...(deps.replaceStoredKey ? { replaceStoredKey: deps.replaceStoredKey } : {}),
      ...(deps.addRotatedKey ? { addRotatedKey: deps.addRotatedKey } : {}),
      ...(deps.removeKey ? { removeKey: deps.removeKey } : {}),
      ...(deps.verifyKey ? { verifyKey: deps.verifyKey } : {}),
      ...(deps.recordRotation ? { recordRotation: deps.recordRotation } : {}),
      flushCaches: deps.flushCaches ?? flushCachesThroughGateway,
      ...(deps.verifyLive ? { verifyLive: deps.verifyLive } : {}),
    },
  });
  if (!rotated.ok) {
    return err(rotated.code, rotated.message);
  }
  const { updated, oldKeyLine } = rotated;
  verdict.recordConfirmed();
  const record = getProvider(provider);
  let linkProblem: string | undefined;
  let linkedNow = false;
  if (!record) {
    linkProblem = `${provider}'s connection was not found after rotation`;
  } else if (readRouterPanelMeta(record.meta)?.managementKeyVaultItemId !== managementItem.id) {
    try {
      (deps.link ?? linkRouterManagementKey)({ record, vaultItemId: managementItem.id, by: `agent:${ctx.agentId}` });
      linkedNow = true;
    } catch (error) {
      linkProblem = error instanceof Error ? error.message : String(error);
    }
  }
  if (linkedNow) {
    void Promise.resolve((deps.refreshDiscovery ?? defaultRefreshDiscovery)(provider)).catch(() => {});
  }
  const linkedLine = linkProblem
    ? `The management key was not linked (${linkProblem}): link it with providers link_router_key.`
    : `${managementItem.name} is the router's management key.`;
  const usedFor = await (deps.readUsedFor ?? readUsedForThroughGateway)(profileId);
  const turnOnResult = stayedOff
    ? await askOperatorToTurnOnAfterConnect(
        {
          providerId: provider,
          profileId,
          providerStayedOff,
          accountStayedOff,
          savedKind: "key",
        },
        {
          sessionKey: ctx.sessionKey,
          agentId: ctx.agentId,
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          ...(ctx.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
          sandboxed: false,
        },
        deps.turnOnCard,
      )
    : undefined;
  const usesText = stayedOff ? stayedOffUsesNote(usedFor) : connectedUsesNote(usedFor);
  const turnOnSuffix = turnOnResult ? ` ${turnOnResult.note}` : "";
  return {
    status: "ok",
    rotated: true,
    provider,
    profile: profileId,
    baseUrl: endpoint,
    managementKey: managementItem,
    managementKeyLinked: !linkProblem,
    clientKey: { ref: updated.ref, boundTo: endpoint },
    ...(usedFor ? { usedFor: usedFor.rows, stepOpen: usedFor.stepOpen } : {}),
    ...(providerStayedOff ? { providerStayedOff: true } : {}),
    ...(accountStayedOff ? { accountStayedOff: true } : {}),
    ...(turnOnResult?.ok
      ? { turnOnPending: true, turnOnApprovalId: turnOnResult.approvalId }
      : turnOnResult
        ? { turnOnCardError: turnOnResult.error }
        : {}),
    note: stayedOff
      ? `Rotated: Arc added a new client key for ${profileId} on the router at ${host}, updated its Vault item in place (keeping places, order, and billing intact), and ${oldKeyLine} That key goes only to ${endpoint}; nobody, you included, holds or sees it. ${linkedLine}${turnOnSuffix}${usesText ? ` ${usesText}` : ""}`
      : `Rotated: Arc added a new client key for ${profileId} on the router at ${host}, switched every use in Arc over to it (its Vault item updated in place, keeping places, order, and billing intact), and ${oldKeyLine} That key goes only to ${endpoint}; nobody, you included, holds or sees it. ${linkedLine} ${usesText}`,
  };
}

export type ConnectRouterAsOperatorDeps = ConnectRouterDeps & {
  findMintedKeyRef?: (provider: string, label: string) => Promise<HostAppVaultRef | undefined>;
  /** The one audit line for a connect with no confirm (no key in it). */
  audit?: (line: string) => void;
};

const OPERATOR_CONNECT_CODES: ReadonlySet<string> = new Set<HostAppRouterConnectCode>([
  "invalid_params",
  "not_router",
  "router_elsewhere",
  "refused",
  "vault_unavailable",
  "router_refused",
  "connect_failed",
  "client_key_not_live",
]);

function operatorRefusal(code: string, message: string): HostAppRouterConnectResult {
  return {
    ok: false,
    code: (OPERATOR_CONNECT_CODES.has(code) ? code : "refused") as HostAppRouterConnectCode,
    message,
  };
}

/**
 * `connectRouterAsOperator` (T-992c9b4b8aec): the operator's own `connect_router`, called by an operator extension for
 * a router it set up (the hosted router). The same checks and the same steps as the agent tool, through
 * `mintAndConnectRouter`, with no confirm: the customer's tick is the consent (Arc lead, 7 Dec 2026, 13:04). The
 * management key is checked as the operator's own link is (`operator-link`), since no chat project is involved.
 * Account `cliproxy:default`, provider `cliproxy`. Already connected to this router with a key Arc made and this
 * management key linked: nothing changes (`alreadyConnected`). It never moves a row and never rotates.
 * The caller's operator check is the bridge's (`gateway/host-apps-operator.ts`); `pluginId` is trusted here.
 */
export async function executeConnectRouterAsOperator(
  pluginId: string,
  params: { baseUrl?: unknown; managementKeyRef?: unknown },
  deps: ConnectRouterAsOperatorDeps = {},
): Promise<HostAppRouterConnectResult> {
  const provider = "cliproxy";
  const label = "default";
  const managementItemId = vaultItemIdOf(params?.managementKeyRef);
  const rawBaseUrl = typeof params?.baseUrl === "string" ? params.baseUrl.trim() : "";
  if (!managementItemId || !rawBaseUrl) {
    return operatorRefusal("invalid_params", "baseUrl and managementKeyRef are required.");
  }
  const endpoint = /[?#]/u.test(rawBaseUrl) ? undefined : normalizeCliProxyBaseUrl(rawBaseUrl);
  const routerRoot = normalizeRouterUpstreamRootUrl(endpoint);
  const writeRoot = routerManagementWriteRoot(routerRoot);
  if (!endpoint || !routerRoot || !writeRoot) {
    return operatorRefusal(
      "invalid_params",
      "baseUrl must be an https:// router address (or http:// to this computer) with no credentials, query or fragment.",
    );
  }
  const getProvider = deps.getProvider ?? getProviderDefault;
  const existing = getProvider(provider);
  if (existing && !isCliProxyProviderRecord(existing)) {
    return operatorRefusal("not_router", `"${provider}" is connected, but not as a CLIProxyAPI router.`);
  }
  const existingRoot = existing ? normalizeRouterUpstreamRootUrl(existing.baseUrl) : undefined;
  if (existing && existingRoot !== routerRoot) {
    return operatorRefusal(
      "router_elsewhere",
      `${provider} is already connected to the router at ${existingRoot ? new URL(existingRoot).host : "another address"}; nothing was changed.`,
    );
  }
  const validated = await (deps.validate ?? ((id, check) => validateRouterManagementKeyVaultItem(id, {}, check)))(
    managementItemId,
    { mode: "operator-link" },
  );
  if (!validated.ok) {
    return operatorRefusal(
      validated.code === "locked" || validated.code === "unavailable" ? "vault_unavailable" : "refused",
      validated.message,
    );
  }
  const hasMintedKey = await (deps.mintedKeyExists ?? routerMintedClientKeyExists)(provider, label);
  const linkedHere =
    existing !== undefined && readRouterPanelMeta(existing.meta)?.managementKeyVaultItemId === validated.item.id;
  if (hasMintedKey && linkedHere) {
    const ref = await (deps.findMintedKeyRef ?? findRouterMintedClientKeyRef)(provider, label);
    if (ref) {
      return {
        ok: true,
        provider,
        profileId: `${provider}:${label}`,
        baseUrl: endpoint,
        clientKeyRef: ref,
        managementKeyLinked: true,
        alreadyConnected: true,
        ...(existing.enabled === false ? { providerStayedOff: true } : {}),
      };
    }
  }
  if (hasMintedKey) {
    return operatorRefusal(
      "refused",
      `Arc already made a client key for ${provider}:${label}, but the connection is not complete; disconnect ${provider} first to make a new one.`,
    );
  }
  const replaceFacts = existing
    ? await (deps.readReplaceConfirm ?? buildCliProxyReplaceConfirmFacts)({
        providerId: provider,
        existing,
        nextBaseUrl: endpoint,
      })
    : undefined;
  const by = `operator-extension:${pluginId}`;
  const connectAsOperator = async (request: Record<string, unknown>) => {
    const operatorConnectToken = issueOperatorRouterConnectToken({ provider, label, baseUrl: endpoint });
    return await connectThroughGateway({ ...request, operatorConnectToken });
  };
  const result = await mintAndConnectRouter({
    provider,
    label,
    endpoint,
    routerRoot,
    host: writeRoot.host,
    projectId: undefined,
    managementItem: validated.item,
    hadExistingProvider: existing !== undefined,
    alreadyThere: false,
    ...(replaceFacts ? { acknowledgeReplace: replaceFacts.fingerprint } : {}),
    actor: { requestedBy: by, by },
    recordConfirmed: () =>
      (deps.audit ?? ((line) => log.info(line)))(
        `evt=router-operator-connect plugin=${pluginId} host=${writeRoot.host} provider=${provider}`,
      ),
    deps: { ...deps, connect: deps.connect ?? connectAsOperator },
    getProvider,
  });
  if (result.status !== "ok") {
    return operatorRefusal(
      typeof result.error === "string" ? result.error : "refused",
      typeof result.message === "string" ? result.message : "connect failed",
    );
  }
  const clientKey = result.clientKey as { ref: HostAppVaultRef } | undefined;
  return {
    ok: true,
    provider,
    profileId: typeof result.profile === "string" ? result.profile : `${provider}:${label}`,
    baseUrl: endpoint,
    clientKeyRef: clientKey?.ref as HostAppVaultRef,
    managementKeyLinked: result.managementKeyLinked === true,
    alreadyConnected: false,
    ...(result.providerStayedOff === true ? { providerStayedOff: true } : {}),
  };
}

type ConnectRouterFacts = {
  provider: string;
  label: string;
  host: string;
  endpoint: string;
  itemId: string;
  itemName: string;
  itemKind: string;
  sourceType?: string;
  replaceFacts?: RouterReplaceConfirmFacts;
  fingerprint: string;
};

type Verdict =
  | { ok: true; recordConfirmed: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string };

function connectRouterConfirm(params: {
  confirm: ToolCallConfirm;
  sessionKey: string;
  runId: string;
  facts: ConnectRouterFacts;
  now: number;
}): Verdict {
  const { confirm, facts } = params;
  const sessionKey = params.sessionKey.trim();
  const binding: ConfirmBinding = {
    kind: CONNECT_ROUTER_CONFIRM_KIND,
    sessionKey,
    runId: params.runId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: facts.fingerprint,
  };
  const replacePrefix = facts.replaceFacts ? `${describeRouterReplaceSummary(facts.replaceFacts)} It would also ` : "";
  const what = `${replacePrefix}send the Vault ${facts.itemKind} item "${facts.itemName}" (${facts.itemId}) to the router at ${facts.host} as its management key, have Arc make a new client key there and connect it as ${facts.provider}:${facts.label}, and then ${ROUTER_NAMING_CONFIRM_LINE}`;
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      return answer(
        "confirm_reason_required",
        confirmReasonRequiredMessage({ tool: confirm.tool, why: "you are connecting this router" }),
      );
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, params.now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      return {
        ok: true,
        recordConfirmed: () =>
          void recordConfirmedCall({
            kind: CONNECT_ROUTER_CONFIRM_KIND,
            tool: confirm.tool,
            summary: `that this would ${what}`,
            reason,
            sessionKey,
            runId: params.runId,
            data: {
              provider: facts.provider,
              label: facts.label,
              host: facts.host,
              endpoint: facts.endpoint,
              vaultItemId: facts.itemId,
              ...(facts.sourceType ? { sourceType: facts.sourceType } : {}),
            },
          }),
      };
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, params.now);
  const provenance = facts.sourceType ? `; the item's provenance is ${facts.sourceType}` : "";
  return answer(
    "confirm_required",
    confirmRequiredMessage({
      facts: `this ${confirm.tool} call would ${what}. A management key can read and change every account behind the router; the client key Arc makes goes to ${facts.endpoint} alone, and no agent holds it${provenance}`,
      tool: confirm.tool,
      token,
      intent: "connect it",
      factsChanged: "the Vault item or the router's address changed since that token was issued",
      ...(refused ? { refused } : {}),
    }),
  );
}

function answer(error: "confirm_required" | "confirm_reason_required", text: string): Verdict {
  return { ok: false, error, message: text.slice(error.length + 2) };
}
