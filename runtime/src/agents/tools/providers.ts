/**
 * Provider metadata and connection controls over the same runtime RPCs used by
 * Settings. Secret material never enters this agent-facing tool. Connect and
 * authenticated discovery accept only a native VaultRef to an active,
 * permanent API-key or secret item in the Vault (a secret field's capture, or
 * an item already there that `oc_vault search` finds), and the runtime
 * resolves it inside the provider boundary.
 */

import { ACCOUNT_KIND_LABELS, type AccountKind, accountKindOf } from "../../canon/account-kind.js";
import { API_KEY_CREDENTIAL_TYPE, isSignInCredentialType } from "../../canon/account-plan.js";
import { BILLING_PHRASE_LABELS, isBillingPhrase } from "../../canon/billing-phrase.js";
import {
  OWNER_BILLING_BY_AGENT,
  OWNER_BILLING_MODE_LABELS,
  isOwnerBillingMode,
  ownerBillingSetByWords,
} from "../../canon/owner-billing.js";
import { isPlayerOnePlanProvider } from "../../canon/player-one-plans.js";
import { profileLabelSlug } from "../../canon/profile-label.js";
import { ACCOUNT_USE_KINDS, isRoutingKind, ROUTING_KIND_LABELS, type RoutingKind } from "../../canon/routing-kinds.js";
import { JUDGEMENT_APIS } from "../../catalog/catalogue-format.js";
import { curatedProviderBillingFacts } from "../../catalog/curated-models.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import { issueSharedRouterClearApproval } from "../../gateway/server-methods/shared-router-clear-approval.js";
import {
  DECISIONS_API_META_KEY,
  DECISIONS_ENDPOINT_TYPE,
  DECISIONS_MODELS_META_KEY,
  DECISIONS_RANK_META_KEY,
  DEFAULT_DECISIONS_API,
  readDecisionsApi,
  readDecisionsModels,
  readDecisionsRank,
} from "../../judge/decisions-endpoints.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { VaultRef } from "../../vault/types.js";
import { normalizeCliProxyBaseUrl } from "../providers/cliproxy-wire.js";
import { managedAccountsConnectionProblem } from "../providers/connect-checks.js";
import { getKnownProvider, isUserAddressProvider, resolveKnownProviderRegion } from "../providers/known-providers.js";
import { liveRetargetStores } from "../providers/retarget/stores.js";
import { readAccountUsage } from "./account-usage-load.js";
import { modelRoutingKey, type RoutingUnavailableModel } from "./model-routing-status.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { raiseTakeOnApprovalCard, TAKE_ON_CARD_BUSY } from "./policy/take-on-card.js";
import {
  askOperatorToTurnOnAfterConnect,
  type TurnOnAfterConnectContext,
  type TurnOnAfterConnectDeps,
} from "./provider-turn-on-card.js";
import { executeAccountUse } from "./providers-account-use.js";
import { executeAgentUse } from "./providers-agent-use.js";
import { executeConnectRouter } from "./providers-connect-router.js";
import { executeDisconnect } from "./providers-disconnect.js";
import { connectWithKeyLinkConfirm, KeyLinkAnswer, type KeyLinkToolContext } from "./providers-key-link.js";
import { withMachineSignInLine } from "./providers-machine-sign-in.js";
import { executeNameAdapterAccounts as executeNameRouterAccounts } from "./providers-name-adapter-accounts.js";
import { executeRetarget } from "./providers-retarget.js";
import { executeLinkRouterKey } from "./providers-router-key.js";
import { connectWithRouterReplaceConfirm, RouterReplaceAnswer } from "./providers-router-replace.js";
import { stripSandboxedAccountRow, stripSandboxedIssue } from "./providers-sandbox-emails.js";
import { executeSetBilling } from "./providers-set-billing.js";
import { executeSetOrder, POOL_ORDER_NOTE, readPoolOrders } from "./providers-set-order.js";
import { executeSignIn, executeSignInStatus } from "./providers-sign-in.js";
import { executeUseFor } from "./providers-use-for.js";
import { executeUsePlan } from "./providers-use-plan.js";
import { executeUseReset } from "./providers-use-reset.js";
import {
  type AccountUsedFor,
  askUsedFor,
  connectedUsesNote,
  modelsOffNote,
  planAskedOnceOnNote,
  PROVIDERS_PAGE,
  readUsedFor,
  stayedOffUsesNote,
} from "./providers-used-for.js";
import { CALL_CONFIRM_PROPERTIES } from "./registry/tool-schemas.js";
import { type ProfileIdParams, runWithSandboxedProfileIds } from "./sandboxed-profile-ids.js";

export type { AccountUsedFor };

/** The only connect labels a sandboxed caller may use. */
const SANDBOXED_CONNECT_LABEL_RE = /^(?:default|account-\d{1,6})$/u;

const NativeVaultRefSchema = {
  type: "object",
  additionalProperties: false,
  required: ["source", "provider", "id"],
  properties: {
    source: { type: "string", const: "vault" },
    provider: { type: "string", const: "player-one" },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;
const RAW_CREDENTIAL_FIELDS = new Set([
  "accessToken",
  "apiKey",
  "apiToken",
  "api_key",
  "bearerToken",
  "credential",
  "key",
  "secret",
  "token",
  "value",
]);

/** The params of `providers` that carry account ids, mapped from stand-ins for a sandboxed caller. */
const PROVIDERS_PROFILE_ID_PARAMS: ProfileIdParams = {
  single: ["profileId"],
  list: ["order"],
  providerOrAccount: ["provider", "to"],
};

/** A cooldown row for a sandboxed caller: labelled by its account id, never by the account's name or id tail. */
function labelCooldownById(row: unknown): unknown {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return row;
  }
  const { label: _label, ...rest } = row as Record<string, unknown>;
  return typeof rest.profileId === "string" ? { ...rest, label: rest.profileId } : rest;
}

/** A sandboxed caller's account id that names no account it was shown: answered as an unknown account. */
function refuseUnknownAccount(given: string) {
  return err("not_found", `No account "${given}". Use action=list to see the account ids.`);
}

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function parseCredentialRef(raw: unknown): { ref: VaultRef } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      error:
        "credentialRef must be a native VaultRef object ({source:'vault', provider:'player-one', id}) to an API-key item in the Vault: a secret field's capture, or the `ref` oc_vault search returns. Raw keys and legacy vault: tokens are rejected.",
    };
  }
  const candidate = raw as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => !["source", "provider", "id"].includes(key))) {
    return { error: "credentialRef must contain only source, provider, and id." };
  }
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (candidate.source !== "vault" || candidate.provider !== "player-one" || !id || id.length > 200) {
    return { error: "credentialRef must be a native VaultRef object." };
  }
  return { ref: { source: "vault", provider: "player-one", id } };
}

function rejectsRawCredentialInput(params: Record<string, unknown>): boolean {
  return Object.keys(params).some((key) => RAW_CREDENTIAL_FIELDS.has(key));
}

interface DiscoverResult {
  reachable: boolean;
  status?: number;
  authRequired?: boolean;
  models: string[];
  error?: string;
}

/** Slugify a display name into a stable provider id. */
function slugId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Normalise an OpenAI-compatible base URL. A bare host (no path, or just "/")
 * gets the conventional `/v1` appended; a base that ALREADY carries a path -- e.g.
 * z.ai's `https://api.z.ai/api/paas/v4`, or an explicit `.../v1` -- is used as-is,
 * so we never double up to `.../v4/v1` (which 404s on /models and /chat/completions).
 */
function openaiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    if (!u.pathname || u.pathname === "/") {
      return `${trimmed}/v1`;
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

function normalizeConnection(params: Record<string, unknown>) {
  const apiType = textFromUnknown(params.apiType ?? "openai").toLowerCase();
  const isOllama = apiType === "ollama";
  // A decisions endpoint (judge/decisions-endpoints.ts) has no chat `api`:
  // nothing routes chat to it. On OpenAI's Decisions API (the default wire) it
  // takes the same `/v1` base as a chat endpoint; on another wire its base is
  // kept as given, since the wire's path hangs off it (judge/decisions-url.ts).
  if (apiType === "decisions") {
    const raw = textFromUnknown(params.baseUrl ?? "")
      .trim()
      .replace(/\/+$/, "");
    const wire = params.judgementApi ?? DEFAULT_DECISIONS_API;
    return {
      isOllama: false,
      isDecisions: true,
      id: slugId(textFromUnknown(params.name ?? params.id ?? "")),
      baseUrl: wire === DEFAULT_DECISIONS_API ? openaiBaseUrl(raw) : raw,
      api: undefined,
      type: DECISIONS_ENDPOINT_TYPE,
    };
  }
  const raw = textFromUnknown(params.baseUrl ?? "")
    .trim()
    .replace(/\/+$/, "");
  const id = slugId(textFromUnknown(params.provider ?? params.name ?? params.id ?? ""));
  const isCliProxy = !isOllama && id === "cliproxy";
  return {
    isOllama,
    id,
    // Ollama: the native API lives at the host root (strip a trailing /api).
    // CLIProxyAPI: normalize to `<root>/v1` so bare-root and `/v1` addresses
    // hit `/v1/models` and match stored connections identically.
    baseUrl: isOllama
      ? raw.replace(/\/api$/i, "")
      : isCliProxy
        ? (normalizeCliProxyBaseUrl(raw) ?? openaiBaseUrl(raw))
        : openaiBaseUrl(raw),
    isDecisions: false,
    api: isOllama ? "ollama" : "openai-completions",
    type: isOllama ? "ollama" : isCliProxy ? "cliproxy" : "openai_compat",
  };
}

/**
 * An onboard.status account row with the kind of account it is ("API",
 * "Subscription" or "Included", canon/account-kind.ts) as `account`: from its
 * provider's catalogue file and the row's own credential (a sign-in, an API
 * key, or the operator's plan answer). A row of a provider the catalogue has
 * no file for says "API" when it holds an API key, and is otherwise returned
 * as it came.
 */
export function withAccountKind(row: Record<string, unknown>): Record<string, unknown> {
  const provider = typeof row.canonicalProvider === "string" ? row.canonicalProvider : row.provider;
  if (typeof provider !== "string") {
    return row;
  }
  // Prefer the runtime's own accountKind (which already incorporates owner-set Flat rate / Free billing).
  const explicit = row.accountKind;
  if (explicit === "api" || explicit === "subscription" || explicit === "included") {
    return { ...row, account: ACCOUNT_KIND_LABELS[explicit as AccountKind] };
  }
  const ownerBilling = row.ownerBilling as { default?: { mode?: unknown } } | undefined;
  if (ownerBilling?.default && isOwnerBillingMode(ownerBilling.default.mode)) {
    if (ownerBilling.default.mode === "flat_rate") {
      return { ...row, account: ACCOUNT_KIND_LABELS.subscription };
    }
    if (ownerBilling.default.mode === "free") {
      return row;
    }
  }
  const type = typeof row.type === "string" ? row.type.trim().toLowerCase() : undefined;
  const kind = accountKindOf(curatedProviderBillingFacts(provider), {
    signIn: isSignInCredentialType(type),
    onPlan: row.accountPlan === true,
    declinedPlan: row.accountPlanDeclined === true,
    // A keyless config row (a local endpoint) is typed "api_key" but holds no key.
    apiKey: type === API_KEY_CREDENTIAL_TYPE && row.keyless !== true,
  });
  return kind ? { ...row, account: ACCOUNT_KIND_LABELS[kind] } : row;
}

/** How many per-model billing settings `list`'s summary names one by one. */
const OWNER_BILLING_SUMMARY_MODELS = 8;

/** An account row's `billing` in the words the pages show ("Pay per use"), plus who set its owner billing. */
export function withBillingWords(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = isBillingPhrase(row.billing)
    ? { ...row, billing: BILLING_PHRASE_LABELS[row.billing] }
    : { ...row };
  const owner = row.ownerBilling as
    | {
        configurable?: boolean;
        default?: { mode?: unknown; by?: unknown; allowedBy?: unknown };
        models?: Record<string, { mode?: unknown; by?: unknown; allowedBy?: unknown }>;
      }
    | undefined;
  if (owner?.configurable === true) {
    const modeLabel = (mode: unknown) =>
      isOwnerBillingMode(mode) ? OWNER_BILLING_MODE_LABELS[mode] : OWNER_BILLING_MODE_LABELS.not_set;
    // Who set it, in the words Accounts uses, from the operator's side ("you" reads "the operator" here).
    const setterOf = (entry: { by?: unknown; allowedBy?: unknown }) =>
      entry.by === OWNER_BILLING_BY_AGENT
        ? ownerBillingSetByWords({
            by: OWNER_BILLING_BY_AGENT,
            ...(entry.allowedBy === "operator" ? { allowedBy: "operator" as const } : {}),
          }).replace("by you", "by the operator")
        : "the operator";
    const defaultPart = owner.default
      ? `${modeLabel(owner.default.mode)}, set by ${setterOf(owner.default)}`
      : OWNER_BILLING_MODE_LABELS.not_set;
    const models = owner.models && typeof owner.models === "object" ? Object.entries(owner.models) : [];
    const shown = models
      .slice(0, OWNER_BILLING_SUMMARY_MODELS)
      .map(([model, entry]) => `${model} ${modeLabel(entry.mode)} (set by ${setterOf(entry)})`);
    const more = models.length > shown.length ? ` and ${models.length - shown.length} more` : "";
    const overrides = shown.length > 0 ? `; per model: ${shown.join(", ")}${more}` : "";
    out.ownerBillingSummary = `${defaultPart}${overrides} (action=set_billing changes it: Pay per use and Not set after your confirm, Flat rate and Free on the operator's Allow)`;
  }
  return out;
}

/**
 * Connect a decisions endpoint (judge/decisions-endpoints.ts): a provider of
 * the decisions type, with its model ids, its wire and its rank in meta and the
 * captured key in auth-profiles. Its id may not take over a built-in provider
 * or a connection of another kind, whose accounts and settings would then
 * answer to it.
 */
async function connectDecisionsEndpoint(
  conn: { id: string; baseUrl: string },
  raw: { models: unknown; judgementApi: unknown; rank: unknown },
  link: { credentialRef: VaultRef; label: string; projectId: string; requestedBy?: string },
  keyLink: { toolParams: Record<string, unknown>; ctx: KeyLinkToolContext },
  turnOn?: { ctx: TurnOnAfterConnectContext; deps?: TurnOnAfterConnectDeps },
) {
  const models = readDecisionsModels(raw.models);
  if (!models.ok) {
    return err("invalid_params", models.message);
  }
  const wire = readDecisionsApi(raw.judgementApi);
  if (!wire) {
    return err("invalid_params", `judgementApi must be one of ${JUDGEMENT_APIS.join(", ")}.`);
  }
  const rank = raw.rank === undefined ? undefined : readDecisionsRank(raw.rank);
  if (raw.rank !== undefined && rank === undefined) {
    return err("invalid_params", "rank must be a whole number from 1; leave it out to put the endpoint first.");
  }
  if (getKnownProvider(conn.id)) {
    return err("invalid_params", `"${conn.id}" is a built-in provider. Give the decisions endpoint a name of its own.`);
  }
  let address: URL | undefined;
  try {
    address = new URL(conn.baseUrl);
  } catch {
    address = undefined;
  }
  // The judge calls only an http(s) address (judge/decisions-url.ts): refuse another now rather than at the first call.
  if (address?.protocol !== "https:" && address?.protocol !== "http:") {
    return err("invalid_params", "baseUrl must be the endpoint's address, such as https://decisions.example.com.");
  }
  return await withLoopbackGateway(async (client) => {
    const listed = await client.request<{ providers?: Array<Record<string, unknown>> }>("providers.list", {});
    const existing = (listed?.providers ?? []).find((row) => row.id === conn.id);
    if (existing && existing.type !== DECISIONS_ENDPOINT_TYPE) {
      return err(
        "invalid_params",
        `"${conn.id}" is already connected as another kind of provider. Give the decisions endpoint a name of its own.`,
      );
    }
    const connected = await connectWithKeyLinkConfirm({
      ...keyLink,
      request: (extra) =>
        client.request<{
          profileId?: string;
          providerStayedOff?: boolean;
          accountStayedOff?: boolean;
        }>("providers.connect", {
          ...(keyLink.ctx.sessionKey ? { requestedFrom: keyLink.ctx.sessionKey } : {}),
          ...(keyLink.ctx.runId ? { requestedRunId: keyLink.ctx.runId } : {}),
          ...extra,
          provider: {
            id: conn.id,
            type: DECISIONS_ENDPOINT_TYPE,
            baseUrl: conn.baseUrl,
            discovery: false,
            meta: {
              [DECISIONS_MODELS_META_KEY]: models.value,
              [DECISIONS_API_META_KEY]: wire,
              ...(rank !== undefined ? { [DECISIONS_RANK_META_KEY]: rank } : {}),
            },
          },
          credentialRef: link.credentialRef,
          ...(link.label ? { profileLabel: link.label } : {}),
          ...(link.projectId ? { projectId: link.projectId } : {}),
          ...(link.requestedBy ? { requestedBy: link.requestedBy } : {}),
          holdBillingUses: true,
        }),
    });
    const profileId = connected?.profileId ?? `${conn.id}:${link.label || "default"}`;
    const providerStayedOff = connected?.providerStayedOff === true;
    const accountStayedOff = connected?.accountStayedOff === true;
    const turnOnResult =
      (providerStayedOff || accountStayedOff) && turnOn
        ? await askOperatorToTurnOnAfterConnect(
            {
              providerId: conn.id,
              profileId,
              providerStayedOff,
              accountStayedOff,
              savedKind: "key",
            },
            turnOn.ctx,
            turnOn.deps,
          )
        : undefined;
    const usedFor = await readUsedFor(client, profileId);
    const stayedOff = providerStayedOff || accountStayedOff;
    const usesText = stayedOff ? stayedOffUsesNote(usedFor) : connectedUsesNote(usedFor);
    const turnOnSuffix = turnOnResult ? ` ${turnOnResult.note}` : "";
    const decisionsNote = stayedOff
      ? `Saved the decisions endpoint key.${turnOnSuffix}${usesText ? ` ${usesText}` : ""}`
      : `Connected as a decisions endpoint. ${usesText} Once it is on for decisions, the decide tool uses ${conn.id}/${models.value[0]} unless a built-in decision model provider is connected or the operator picks another on Admin > Routing & Models > Other Uses > Decisions, and falls back through its other models in the order given. The key is not checked until the first call: try a small decide call naming model "${conn.id}/${models.value[0]}".`;
    return ok({
      id: conn.id,
      profile: profileId,
      baseUrl: conn.baseUrl,
      models: models.value,
      judgementApi: wire,
      ...(rank !== undefined ? { rank } : {}),
      ...(usedFor ? { usedFor: usedFor.rows, stepOpen: usedFor.stepOpen } : {}),
      ...(providerStayedOff ? { providerStayedOff: true } : {}),
      ...(accountStayedOff ? { accountStayedOff: true } : {}),
      ...(turnOnResult?.ok
        ? { turnOnPending: true, turnOnApprovalId: turnOnResult.approvalId }
        : turnOnResult
          ? { turnOnCardError: turnOnResult.error }
          : {}),
      note: decisionsNote,
    });
  });
}

type UseForAnswer = Awaited<ReturnType<typeof executeUseFor>>;

/** What the connect's note says while chat on the account waits, because it ends the operator's free trial. */
function trialCardNote(card: UseForAnswer): string {
  const asked =
    "note" in card
      ? String(card.note)
      : `They could not be asked here: ask them to switch Chat on in the account's window on the Accounts page (${PROVIDERS_PAGE}).`;
  return `Chat on it stays off for now, because switching it on ends the operator's Player One free trial. ${asked}`;
}

/** What the connect's note says while the operator is asked whether the account is on a plan. */
function planCardNote(card: UseForAnswer, asks = "is on a plan"): string {
  const asked =
    "note" in card
      ? String(card.note)
      : `They could not be asked here: ask them to answer in the account's window on the Accounts page (${PROVIDERS_PAGE}).`;
  return `Nothing of it is used by itself until the operator says whether this account ${asks}. ${asked}`;
}

/** What a connect answers: the account, what stayed off with it, and what the operator is still to be asked about it. */
type JustConnected = {
  profileId: string;
  providerStayedOff: boolean;
  accountStayedOff: boolean;
  heldForTrial: boolean;
  usedFor: AccountUsedFor | undefined;
};
type HeldUseCards = { planCard?: UseForAnswer; trialCard?: UseForAnswer };

/** The connect's note on what the account is used for, now or once it is back on. */
function usesAfterConnectNote(connected: JustConnected, cards: HeldUseCards): string {
  const { usedFor } = connected;
  const asks = usedFor?.planQuestion?.words?.asks;
  if (connected.providerStayedOff || connected.accountStayedOff) {
    return usedFor?.planQuestion ? planAskedOnceOnNote(asks) : stayedOffUsesNote(usedFor);
  }
  if (cards.planCard) {
    return planCardNote(cards.planCard, asks);
  }
  return `${connectedUsesNote(usedFor)}${cards.trialCard ? ` ${trialCardNote(cards.trialCard)}` : ""}`;
}

/**
 * `ctx` is the agent's tool context. Its agent id goes with each link as
 * `requestedBy`, so a key the agent itself just asked for in a form card may
 * go to a custom endpoint, and nobody else's (vault/provider-credential-destination.ts).
 */
export function createProvidersTool(ctx?: {
  agentId?: unknown;
  sessionKey?: unknown;
  runId?: unknown;
  sandboxed?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
  turnOnCard?: TurnOnAfterConnectDeps;
}) {
  const requestedBy = typeof ctx?.agentId === "string" && ctx.agentId.trim() ? ctx.agentId.trim() : undefined;
  const keyLinkCtx: KeyLinkToolContext = {
    ...(requestedBy ? { agentId: requestedBy } : {}),
    ...(typeof ctx?.sessionKey === "string" ? { sessionKey: ctx.sessionKey } : {}),
    runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
    sandboxed: ctx?.sandboxed === true,
  };
  // Whether a new account is on a plan is the operator's to say: they are asked at once, on the card that switches it on.
  const askPlan = (profileId: string, reason: unknown) =>
    executeUseFor(
      { profileId, reason },
      {
        sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
        agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
        operatorDeviceTurn: ctx?.operatorDeviceTurn,
        sandboxed: ctx?.sandboxed === true,
      },
    );
  // Chat on the account ends the operator's free trial: the runtime left it off, and they are asked at once.
  const askTrial = (profileId: string, reason: unknown) =>
    executeUseFor(
      { profileId, kinds: ["chat"], reason },
      {
        sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
        agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
        operatorDeviceTurn: ctx?.operatorDeviceTurn,
        sandboxed: ctx?.sandboxed === true,
      },
    );
  // One question at a time: where the provider or the account stayed off, the operator is asked to turn it on first, and
  // whether it is on a plan or may end their trial waits for that answer.
  const askAboutHeldUses = async (connected: JustConnected, reason: unknown): Promise<HeldUseCards> => {
    if (connected.providerStayedOff || connected.accountStayedOff) {
      return {};
    }
    if (connected.usedFor?.planQuestion) {
      return { planCard: await askPlan(connected.profileId, reason) };
    }
    return connected.heldForTrial ? { trialCard: await askTrial(connected.profileId, reason) } : {};
  };
  const turnOnCtx: TurnOnAfterConnectContext = {
    sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
    agentId: requestedBy ?? "main",
    ...(keyLinkCtx.runId ? { runId: keyLinkCtx.runId } : {}),
    ...(ctx?.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
    sandboxed: ctx?.sandboxed === true,
  };
  const tool = {
    name: "providers",
    label: "Connect AI providers (discover models + link a Vault key)",
    description:
      "Connect and manage AI providers using a native Vault reference (`credentialRef` from a secret form field or `oc_vault` search). Linking reads no secret value; never accept, request, resolve, or forward a raw key or legacy `vault:` token. Existing keys bind only to their own provider's endpoints; custom endpoints need a key captured for them. Load the `models-providers` skill for data-terms consent, Used-for billing rules, and GitHub Copilot sign-in steps. Actions: `list` (default) returns connected providers, accounts, usage windows, failover order, active router issues, skipped models, `usedFor` rows, and `turnedOff` models. `used_for` returns an account's per-kind rows alone (answer what a key is used for from it). `available` lists installed provider types plus custom OpenAI-compatible and Ollama options. `discover` fetches live models from a custom `baseUrl` (`apiType='decisions'` connects a custom decisions server; see `decision-provider-setup`). With `provider: 'player-one-provider'`, `discover` instead checks which Player One AI plans this install has (Player One Cloud only), with or without a `baseUrl`, and never lists that endpoint's models; a plan's model shows as Player One AI. `use_plan` (`planId`) brings Player One AI back on a plan the operator removed (one `discover` lists with `account: 'removed'`); asks to confirm first. `connect` links a Vault key (`provider` for a known provider, `name` and `baseUrl` for custom; distinct `label` adds another account, same `label` replaces its key and keeps places; new accounts hold billing uses). `use_for` enables automatic kinds in chat (raises an approval card for any kind that can bill). `set_order` shows the order each account pool tries a provider's accounts in; given `order`, it changes nothing and returns the `routing` update_pool call that sets it (the operator approves a card). `set_place` moves one account down to `not_routable` for a kind, or up via `use_for` or the chat notice grant. `disconnect` removes a provider (confirms with counts when still in use, and when it holds Player One AI's plan accounts, since Player One AI may be the only AI). `test` runs a live account check (may cost a fraction of a cent). `cooldowns` and `clear_cooldown` inspect or lift account cooldowns. `sign_in` and `sign_in_status` run GitHub Copilot device sign-in from the operator's chat only. `agent_use` (main or owner only) toggles a sign-in account's \"Let my agents use it\" switch: turning on asks the operator on a card. `account_use` (`profileId`, `allowed`, `use` arc|unattended|others, arc by default) sets an account's \"Use in Arc\" or other use switch: off at once; turning on asks the operator on a card that shows the provider's terms; an account off in Arc is never used, picked or not. `retarget` moves references onto another connection (run `dryRun: true` first, then apply with confirm). `link_router_key` links a Vault management key to a CLIProxyAPI router (confirms first). `connect_router` (`baseUrl`, `managementKey` Vault ref, optional `provider` defaulting to `cliproxy`) connects a remote CLIProxyAPI router by minting an endpoint-bound client key in the Vault, adding it to the router, connecting it, and linking the management key without exposing the key (asks to confirm once, naming the management key and host, unless already connected there with that key); that confirm also has Arc name each account behind the router that has no name yet (a1, a2…), which other apps on the router see too. Pass `rotate: true` to replace an existing Arc-minted client key in place on the same router without resetting places or billing. `name_router_accounts` (optional `provider`, default `cliproxy`) names them later, after its own confirm; accounts that already have a name keep it. `set_billing` sets how a router or custom account bills (`flat_rate` and `free` raise an approval card; `pay_per_use` and `not_set` confirm). Safety stop: you can see a `disabled` account on `list` but CANNOT change it (only the operator can switch accounts on or off on Admin → Accounts & Pools). Never pick an outside-routing or paying use without operator approval.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "available",
            "discover",
            "connect",
            "used_for",
            "use_for",
            "set_order",
            "set_place",
            "disconnect",
            "cooldowns",
            "clear_cooldown",
            "test",
            "sign_in",
            "sign_in_status",
            "agent_use",
            "account_use",
            "retarget",
            "link_router_key",
            "connect_router",
            "name_router_accounts",
            "set_billing",
            "use_plan",
            "use_reset",
          ],
          description: "What to do. Defaults to 'list'.",
        },
        provider: {
          type: "string",
          description:
            "connect (known or plugin provider): the provider id from `available` (e.g. 'anthropic', 'xai', 'zai', 'openrouter', 'player-one-provider', 'cliproxy'). Pass `baseUrl` alongside `provider` only for providers that declare a user-set address (such as 'cliproxy'). Omit for a custom endpoint (use name+baseUrl instead). discover: optional provider id (e.g. 'cliproxy') so credential provenance is checked against that provider. used_for: every account of this provider. set_order/disconnect: the id of the provider to act on (any id from action=list, custom ids included). clear_cooldown: the bare provider id, which lifts EVERY account of that provider -- to lift one account, pass profileId instead. test: the provider whose account to test (with no profileId, the account that would serve a call now). sign_in: 'github-copilot', the one provider that signs in from the chat. retarget: the old connection whose references move (it may already be removed).",
        },
        place: {
          type: "string",
          enum: ["routable", "not_routable"],
          description:
            "set_place: 'routable' (used automatically; operator only, except chat with the notice's grant) or 'not_routable' (only when picked).",
        },
        kind: {
          type: "string",
          enum: [...ACCOUNT_USE_KINDS],
          description:
            "set_place: the kind the place is for (chat when left out): chat, judgement (Decisions), web-search, image-generation (Making images), image-description (Describing images), video-description, pdf-reading, transcription, spoken-replies, live-voice (Live calls) or embedding (Memory search).",
        },
        grant: {
          type: "string",
          description:
            "set_place with place='routable' and kind chat: the one-time grant from the first message of the chat the 'Make them routable' notice opened. No grant covers another kind; never invent or repeat one.",
        },
        planId: {
          type: "string",
          description:
            "use_plan: the id of the Player One AI plan to bring back, as discover with provider 'player-one-provider' lists it.",
        },
        resetId: {
          type: "string",
          description: "use_reset: the reset to use, an id from the account's usage.limitResets in action=list.",
        },
        reason: {
          type: "string",
          description:
            "use_reset: why, which the operator reads on the card. use_for, or set_place place='routable': why, in one sentence the operator reads on the card. agent_use: why, in one line.",
        },
        kinds: {
          type: "array",
          items: { type: "string", enum: [...ACCOUNT_USE_KINDS] },
          description:
            "use_for: the kinds to use the account for automatically (for example ['judgement'] for Decisions). Left out: what the last step of adding it proposes.",
        },
        profileId: {
          type: "string",
          description:
            "set_place / used_for / use_for: the account ('<provider>:<label>', from action=list). clear_cooldown: the exact account to lift, as returned by action=cooldowns (e.g. 'openai-codex:1a2b...'). Clears only that account's cooldown, leaving sibling accounts' backoff intact. test: the account to test, an id from action=list (or a memory account's id). sign_in: a GitHub Copilot account to sign back in ('github-copilot:<label>'); left out, the sign-in adds an account.",
        },
        allowed: {
          type: "boolean",
          description: "agent_use: true lets agents use the account. account_use: true turns the switch on.",
        },
        use: {
          type: "string",
          enum: ["arc", "agents", "unattended", "others"],
          description: "account_use: which switch (arc, Use in Arc, when left out).",
        },
        billing: {
          type: "string",
          enum: ["pay_per_use", "flat_rate", "free", "not_set"],
          description: "set_billing: how the connection (or modelId) bills; not_set clears it.",
        },
        modelId: { type: "string", description: "set_billing: one model's setting, as the connection names it." },
        clearModelOverrides: { type: "boolean", description: "set_billing: drop every per-model setting." },
        to: { type: "string", description: "retarget: the connection to move the references onto." },
        vaultItem: {
          ...NativeVaultRefSchema,
          description:
            "link_router_key: the Vault item holding the router's management key, as oc_vault search returns its `ref`.",
        },
        managementKey: {
          ...NativeVaultRefSchema,
          description:
            "connect_router: the Vault item holding the router's management key, as oc_vault search returns its `ref`.",
        },
        rotate: {
          type: "boolean",
          description:
            "connect_router (optional): replace an existing Arc-minted client key in place on the same router without disconnecting or resetting places/billing.",
        },
        dryRun: { type: "boolean", description: "retarget: list the references only." },
        confirm: CALL_CONFIRM_PROPERTIES.confirm,
        signInId: {
          type: "string",
          description: "sign_in_status: the sign-in to read, as action=sign_in answered it.",
        },
        order: {
          type: "array",
          items: { type: "string" },
          description:
            "set_order: the provider's account ids ('<provider>:<label>') in the order wanted (e.g. ['anthropic:default','anthropic:work']), first tried first; accounts left out follow in their current order. Nothing is written: the answer holds the `routing` update_pool call to make. Omit `order` to see the order each pool has now.",
        },
        label: {
          type: "string",
          description:
            "connect (optional): account label for this key (e.g. 'work'). A DISTINCT label adds a SECOND account for the same provider; the default is 'default'.",
        },
        region: {
          type: "string",
          description:
            "connect (known provider whose keys work in one region only, e.g. 'amazon-bedrock' or 'kimi', or whose data is processed in the region chosen, e.g. 'deepgram'): the region, as the provider's card names it (e.g. 'us-west-2', 'US West (Oregon)', 'China', 'EU'). Omitted, the provider's default region connects. A region the card does not offer is refused.",
        },
        name: {
          type: "string",
          description:
            "connect (custom endpoint): a friendly provider name; it becomes the provider id (slugified). Use for an endpoint that isn't a known provider.",
        },
        baseUrl: {
          type: "string",
          description:
            "discover/connect (custom): the endpoint base URL (host, without /v1 -- a trailing /v1 is tolerated). For Ollama, the host without /api.",
        },
        credentialRef: {
          ...NativeVaultRefSchema,
          description:
            "discover (optional) or connect (required): native VaultRef of an active, permanent API-key item in the Vault (see description).",
        },
        projectId: {
          type: "string",
          description:
            "Optional current project ID from the capture receipt. The gateway rejects a ref owned by another project.",
        },
        apiType: {
          type: "string",
          enum: ["openai", "ollama", "decisions"],
          description:
            "Custom endpoint shape: 'openai' (OpenAI-compatible chat, default), 'ollama' (native), or 'decisions' (a decisions server, for decision models only; needs `models`, and takes `judgementApi` and `rank`).",
        },
        judgementApi: {
          type: "string",
          enum: [...JUDGEMENT_APIS],
          description:
            "connect (apiType 'decisions'): the wire the decisions server speaks. 'openai-decisions' (OpenAI's Decisions API, POST {base}/decisions; the default), 'typesafe-decisions' (TypeSafe's envelope, POST {base}/systemone) or 'google-decisions' (Google's Decisions API, POST {base}/decisions).",
        },
        rank: {
          type: "integer",
          minimum: 1,
          description:
            "connect (apiType 'decisions'): where the endpoint stands among the built-in fallback decision models, on the catalogue's fallback rank (a whole number from 1; a built-in fallback without a rank is 0). Leave it out to put the endpoint ahead of every built-in fallback.",
        },
        models: {
          type: "array",
          items: { type: "string" },
          description:
            "connect (apiType 'decisions'): the decision model ids the endpoint serves, as it names them (e.g. 'typesafe-ai/jev-1.13.0'). The first is the one the decide tool uses unless the operator picks another on Admin > Routing & Models > Other Uses > Decisions.",
        },
      },
      required: [],
    },
    // The runtime invokes tools as execute(toolCallId, params, signal, onUpdate)
    // -- params is the SECOND arg. Reading it as the first (a single-arg
    // signature) binds `params` to the toolCallId STRING, so params.action is
    // undefined and every call silently defaults to "list". Match the contract
    // every other plugin tool uses.
    execute: async (_id: string, params: Record<string, unknown>) => {
      const action = typeof params.action === "string" ? params.action : "list";
      if (rejectsRawCredentialInput(params)) {
        return err(
          "raw_credential_rejected",
          "Raw keys and legacy vault: tokens are not accepted. Use credentialRef: the Vault item's native ref (a secret field's capture, or oc_vault search).",
        );
      }
      const parsedCredentialRef =
        params.credentialRef === undefined ? undefined : parseCredentialRef(params.credentialRef);
      if (parsedCredentialRef && "error" in parsedCredentialRef) {
        return err("invalid_credential_ref", parsedCredentialRef.error);
      }
      try {
        switch (action) {
          case "list": {
            // providers.list is the connection store (per-provider rows);
            // onboard.status carries the per-ACCOUNT view (auth profiles, id
            // '<provider>:<label>') + the failover order the engine uses. Surface
            // those plus router-owned account issues so the agent can explain the
            // real cause without parsing model error strings.
            const result = await withLoopbackGateway(async (client) => {
              const [payload, onboard, health, routing, pools] = await Promise.all([
                client.request<{ providers?: unknown[] }>("providers.list", {}),
                client.request<{ providers?: Array<Record<string, unknown>> }>("onboard.status", {}),
                client.request<{ issues?: unknown[] }>("providers.health", {}),
                client.request<{ unavailable?: RoutingUnavailableModel[] }>("routing.get", {}),
                // The accounts are still listed when the pools can't be read; the order is then said to be unknown.
                readPoolOrders(client).catch(() => undefined),
              ]);
              const accounts = onboard?.providers ?? [];
              // Each stored account's Used for rows, as its panel on the Accounts page draws them.
              const usedFor = await Promise.all(
                accounts.map(async (account) =>
                  account.source === "profile" && typeof account.id === "string"
                    ? await readUsedFor(client, account.id)
                    : undefined,
                ),
              );
              return {
                providers: payload?.providers ?? [],
                accounts: accounts.map((account, index) => {
                  const rows = usedFor[index];
                  return rows
                    ? { ...account, usedFor: rows.rows, ...(rows.stepOpen ? { stepOpen: true } : {}) }
                    : account;
                }),
                ...(pools ? { pools, poolsNote: POOL_ORDER_NOTE } : { poolsUnread: true }),
                issues:
                  ctx?.sandboxed === true ? (health?.issues ?? []).map(stripSandboxedIssue) : (health?.issues ?? []),
                unavailableModels: routing?.unavailable ?? [],
              };
            });
            // Each account's usage as the coordinator holds it now, never waiting on a read.
            const usageOf = readAccountUsage({ refresh: "all" });
            return ok({
              ...result,
              accounts: result.accounts.map((account) => ({
                // A sandboxed session reads no account emails, personal names or provider ids, the sign-in line built without them.
                ...withMachineSignInLine(
                  withBillingWords(
                    withAccountKind(ctx?.sandboxed === true ? stripSandboxedAccountRow(account) : account),
                  ),
                ),
                usage: usageOf(account),
              })),
              note: "`providers` = connected provider rows, each carrying `enabled`. `enabled: false` means the operator switched the WHOLE provider off in Admin → Accounts & Pools: nothing routes to it and none of its models can be chosen to run. Its models stay LISTED so the operator can see what is off, so presence in a catalogue or picker is not evidence it is usable -- never report such a provider as live or available. Like an account disable it is deliberate operator intent: not a fault, nothing to repair, and not yours to change -- say it is switched off and point at Admin → Accounts & Pools. `accounts` = individual credentials, id '<provider>:<label>', each saying what kind of account it is in `account`: API (an API key, billed per token by the provider), Subscription (a plan or sign-in, not a pay-per-token key) or Included (provided with Player One). An account the operator has switched OFF carries `disabled` ({until, setAt, note?}); `until: null` means off until they turn it back on, a number means it comes back by itself then. Nothing routes to a disabled account, and that is deliberate operator intent -- not a fault, nothing to repair, and not yours to lift: switching accounts on and off is done by the operator in Admin → Accounts & Pools. Report it as off rather than as broken. `issues` names active account failures and recovery actions. `unavailableModels` are skipped by automatic routing; a model_not_found entry can still be picked, while an operator_ignored or not_in_catalog one can't be picked for one of Arc's own chats. `pools` = each account pool's own account order. `poolsNote` says how it is used. `poolsUnread` means the pools could not be read, so the order is unknown. `routing` action=update_pool changes a pool's order, on the operator's card; action=set_order with `order` gives the call to make. Each account says how it bills in `billing` and, in `usedFor`, what it is used for: a row for each kind it serves, with how that use bills, whether it is used automatically (`routable`) or only when picked, and, while `stepOpen`, which uses are `held` off until the operator confirms the last step of adding it. A row's `turnedOff` names the provider's models the operator turned off for that kind on the kind's page: the account still serves the kind, those models serve nothing there, named or not, and turning one back on is the operator's, under Turned off on that page. Answer what an account is used for from those rows. A Google Antigravity account (`google-antigravity:<computer>`) is the user's own sign-in in their own Antigravity CLI on one computer, which Arc sends instructions to: its `signIn` line says the computer, the plan, the status (signed in, needs verifying, signed out), that it is used for Antigravity only, and the email, marked when the person told it and nothing checked it. Its `usedFor` is empty, since nothing else in Arc uses it. Its top-level `routable`, `notRoutableReason` and `place` are chat's. Move a kind down with action=set_place. Each account's `usage` is every usage value Arc holds for it: `windows` (each limit, such as 5h or Week, with `usedPercent`, `resetAt` and `resetsIn`, `accountWide` false for a model or feature meter that does not block the account, `full` at 100%), `limitsReached` (limits the provider itself says are used up, with their reset), `extraUsage`, `balance`, `plan`, `readAt`/`age`/`stale`/`freshness` (say the age when stale), `error` and `refreshIssue` (the latest failed read, kept beside the last good figures), and `cooldown`. 'not reported' means the provider gives no such value: never read it as 0. `reported: false` says why there is no reading (no meter for that provider, or none held yet).",
            });
          }
          case "available": {
            // The connectable catalogue: every installed provider type + a
            // "custom" endpoint option, read from the real plugin registry.
            const providers = await withLoopbackGateway(async (client) => {
              const payload = await client.request<{ providers?: unknown[] }>("providers.available", {});
              return payload?.providers ?? [];
            });
            return ok({
              providers,
              note: "Connectable provider types. For a known one, use provider=<id> with the credentialRef of an API-key item in the Vault (a secret field's capture, or oc_vault search). Add a second account with a different label. connectableByAgent:false means it needs browser sign-in in Admin → Accounts & Pools.",
            });
          }
          case "discover": {
            const rawDiscoverBaseUrl = textFromUnknown(params.baseUrl ?? "").trim();
            // Player One AI (A-1201-11): for Player One Provider, discover asks the platform which AI plans this
            // install has and brings their accounts in line (`providers.plans.check`). No address is needed, and one
            // given changes nothing: its models come from the catalogue, and a live `/models` list there would show a
            // plan's real model ids (trust review of #774, P1-1).
            if (isPlayerOnePlanProvider(normalizeConnection(params).id)) {
              const result = await withLoopbackGateway(async (client) =>
                client.request<Record<string, unknown>>("providers.plans.check", {}),
              );
              return ok({
                ...result,
                note:
                  result?.status === "no-source"
                    ? "Player One Provider's plans come with Player One Cloud; this install has none to check. A Player One key can still be connected with action=connect."
                    : "The Player One AI plans this install has. A plan's model shows as Player One AI; its real name is never shown.",
              });
            }
            if (!rawDiscoverBaseUrl) {
              return err("invalid_params", "discover needs baseUrl.");
            }
            const conn = normalizeConnection(params);
            if (parsedCredentialRef && !conn.id) {
              return err(
                "invalid_params",
                "discover with credentialRef requires provider or name so Vault credential provenance can be verified.",
              );
            }
            if (conn.type === "cliproxy" && !normalizeCliProxyBaseUrl(rawDiscoverBaseUrl)) {
              return err(
                "invalid_params",
                "baseUrl must be an http:// or https:// router address with no embedded credentials.",
              );
            }
            if (conn.isDecisions) {
              return err(
                "invalid_params",
                "A decisions endpoint has no standard list of its decision models: connect it with the model ids it serves in `models`.",
              );
            }
            const projectId = typeof params.projectId === "string" ? params.projectId.trim() : "";
            const { payload, routing } = await withLoopbackGateway(async (client) => {
              const [discovery, routingState] = await Promise.all([
                client.request<{ result?: DiscoverResult }>("providers.discover", {
                  provider: {
                    id: conn.id || "discover-probe",
                    type: conn.type,
                    api: conn.api,
                    baseUrl: conn.baseUrl,
                  },
                  ...(parsedCredentialRef ? { credentialRef: parsedCredentialRef.ref } : {}),
                  ...(projectId ? { projectId } : {}),
                  ...(parsedCredentialRef && requestedBy ? { requestedBy } : {}),
                }),
                client.request<{ unavailable?: RoutingUnavailableModel[] }>("routing.get", {}),
              ]);
              return { payload: discovery, routing: routingState };
            });
            const disc = payload?.result;
            const models = disc?.models ?? [];
            if (models.length === 0) {
              return err(
                disc?.authRequired ? "auth_required" : "no_models",
                disc?.authRequired
                  ? "The endpoint is reachable but rejected the key (401/403). Check it in Vault."
                  : (disc?.error ?? "No models found at this endpoint. Check the base URL."),
              );
            }
            const discoveredKeys = new Set(
              models.map((model) => modelRoutingKey(conn.id || "discover-probe", model).toLowerCase()),
            );
            const unavailableModels = (routing?.unavailable ?? []).filter((row) =>
              discoveredKeys.has(row.modelKey.toLowerCase()),
            );
            return ok({
              models,
              count: models.length,
              unavailableModels,
              note: "Show these to the operator, then connect (action=connect) -- all of them, or the subset they pick.",
            });
          }
          case "connect": {
            // A provider whose accounts only its own service makes (Player One Trial's come with a plan) is never
            // connected by hand: refused before anything is asked, whatever the id or the endpoint's type.
            const managed =
              managedAccountsConnectionProblem({ id: textFromUnknown(params.provider ?? "") }) ??
              managedAccountsConnectionProblem(normalizeConnection(params));
            if (managed) {
              return err("managed_provider", managed);
            }
            if (!parsedCredentialRef) {
              return err(
                "invalid_credential_ref",
                "connect needs credentialRef: the native ref of an API-key item in the Vault (a secret field's capture, or oc_vault search).",
              );
            }
            const label = typeof params.label === "string" ? params.label.trim() : "";
            const projectId = typeof params.projectId === "string" ? params.projectId.trim() : "";
            // A stored key that links only after a confirm (providers-key-link.ts).
            const keyLink = { toolParams: params, ctx: keyLinkCtx };

            // (a) KNOWN provider: connect the brand by id; its models come from
            // the curated catalogue. The canonical id keeps the real extension's
            // hooks; a distinct `label` adds a second account.
            const knownId = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
            if (knownId) {
              const available = await withLoopbackGateway(async (client) => {
                const payload = await client.request<{
                  providers?: Array<Record<string, unknown>>;
                }>("providers.available", {});
                return payload?.providers ?? [];
              });
              const entry = available.find((p) => String(p.id).toLowerCase() === knownId);
              if (!entry || entry.custom === true) {
                return err(
                  "unknown_provider",
                  `"${knownId}" isn't a known provider. Use action=available to see the list, or pass name+baseUrl for a custom endpoint.`,
                );
              }
              if (entry.connectableByAgent !== true) {
                return err(
                  "oauth_required",
                  `${textFromUnknown(entry.label ?? knownId)} uses browser sign-in (OAuth) -- I can't complete that from chat. Ask the operator to connect it in Admin → Accounts & Pools.`,
                );
              }
              const region = typeof params.region === "string" ? params.region.trim() : "";
              let regionBaseUrl: string | undefined;
              if (region) {
                const resolved = resolveKnownProviderRegion(knownId, region);
                if ("error" in resolved) {
                  return err("invalid_region", resolved.error);
                }
                regionBaseUrl = resolved.baseUrl;
              }
              const rawBaseUrl = typeof params.baseUrl === "string" ? params.baseUrl.trim() : "";
              const entryCard =
                entry.card && typeof entry.card === "object" && !Array.isArray(entry.card)
                  ? (entry.card as Record<string, unknown>)
                  : undefined;
              const allowsUserBaseUrl =
                isUserAddressProvider(knownId) &&
                Boolean(entryCard?.baseUrlField && typeof entryCard.baseUrlField === "object");
              if (rawBaseUrl && !allowsUserBaseUrl) {
                return err(
                  "invalid_params",
                  `"${knownId}" does not accept a custom baseUrl. Omit baseUrl (or pass region if offered), or connect a custom endpoint with name+baseUrl.`,
                );
              }
              let userBaseUrl: string | undefined;
              if (allowsUserBaseUrl && rawBaseUrl) {
                const normalized = normalizeCliProxyBaseUrl(rawBaseUrl);
                if (!normalized) {
                  return err(
                    "invalid_params",
                    "baseUrl must be an http:// or https:// router address with no embedded credentials.",
                  );
                }
                userBaseUrl = normalized;
              }
              const resolvedBaseUrl = regionBaseUrl ?? userBaseUrl;
              const res = await withLoopbackGateway(async (client) => {
                const r = await connectWithRouterReplaceConfirm({
                  toolParams: params,
                  ctx: keyLinkCtx,
                  request: (replaceExtra) =>
                    connectWithKeyLinkConfirm({
                      ...keyLink,
                      request: (extra) =>
                        client.request<{
                          profileId?: string;
                          baseUrl?: string;
                          rotated?: boolean;
                          providerStayedOff?: boolean;
                          accountStayedOff?: boolean;
                          chatHeldForTrial?: true;
                        }>("providers.connect", {
                          ...(keyLinkCtx.sessionKey ? { requestedFrom: keyLinkCtx.sessionKey } : {}),
                          ...(keyLinkCtx.runId ? { requestedRunId: keyLinkCtx.runId } : {}),
                          ...extra,
                          ...replaceExtra,
                          provider: {
                            id: knownId,
                            type: knownId,
                            ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
                            ...(allowsUserBaseUrl ? { api: "openai-completions", discovery: true } : {}),
                          },
                          credentialRef: parsedCredentialRef.ref,
                          ...(label ? { profileLabel: label } : {}),
                          ...(projectId ? { projectId } : {}),
                          ...(requestedBy ? { requestedBy } : {}),
                          // Every use that can bill stays off until the operator confirms the last step of adding it. The
                          // runtime holds an agent's connect whatever it asks; this says so in the call too.
                          holdBillingUses: true,
                        }),
                    }),
                });
                // Flush so the new provider's models surface in the catalogue +
                // pickers (incl. the image-model list) immediately, exactly like
                // the Settings UI connect path does -- without this the provider
                // only appears after a manual cache flush.
                await client.request("models.flushCaches", {}).catch(() => {});
                const profileId = r?.profileId ?? `${knownId}:${label || "default"}`;
                return {
                  profileId,
                  baseUrl: r?.baseUrl,
                  rotated: r?.rotated === true,
                  heldForTrial: r?.chatHeldForTrial === true,
                  providerStayedOff: r?.providerStayedOff === true,
                  accountStayedOff: r?.accountStayedOff === true,
                  usedFor: await readUsedFor(client, profileId),
                };
              });
              const turnOnResult =
                res.providerStayedOff || res.accountStayedOff
                  ? await askOperatorToTurnOnAfterConnect(
                      {
                        providerId: knownId,
                        profileId: res.profileId,
                        providerStayedOff: res.providerStayedOff,
                        accountStayedOff: res.accountStayedOff,
                        savedKind: "key",
                      },
                      turnOnCtx,
                      ctx?.turnOnCard,
                    )
                  : undefined;
              const cards = await askAboutHeldUses(res, params.reason);
              const connectedBaseUrl = res.baseUrl ?? resolvedBaseUrl;
              const multiAccountNote =
                knownId === "cliproxy"
                  ? "This install keeps one CLIProxyAPI connection."
                  : "Link another Vault key with a different label to add a second account.";
              const stayedOff = res.providerStayedOff || res.accountStayedOff;
              const statusPrefix = stayedOff
                ? res.rotated === true
                  ? `Saved the rotated client key in place${connectedBaseUrl ? ` (${connectedBaseUrl})` : ""} (caches flushed, keeping places, order, and billing intact).`
                  : `Saved the key${connectedBaseUrl ? ` (${connectedBaseUrl})` : ""} (caches flushed).`
                : res.rotated === true
                  ? `Rotated client key in place${connectedBaseUrl ? ` (${connectedBaseUrl})` : ""} (caches flushed, keeping places, order, and billing intact).`
                  : allowsUserBaseUrl
                    ? `Connected${connectedBaseUrl ? ` (${connectedBaseUrl})` : ""} (caches flushed). Models are discovered live from the router.`
                    : "Connected (caches flushed, so its models appear in the pickers right away). Models come from the curated catalogue.";
              const usesText = usesAfterConnectNote(res, cards);
              const turnOnSuffix = turnOnResult ? ` ${turnOnResult.note}` : "";
              return ok({
                provider: knownId,
                profile: res.profileId,
                ...(res.rotated ? { rotated: true } : {}),
                ...(connectedBaseUrl ? { baseUrl: connectedBaseUrl } : {}),
                ...(res.usedFor ? { usedFor: res.usedFor.rows, stepOpen: res.usedFor.stepOpen } : {}),
                ...cards,
                ...(res.providerStayedOff ? { providerStayedOff: true } : {}),
                ...(res.accountStayedOff ? { accountStayedOff: true } : {}),
                ...(turnOnResult?.ok
                  ? { turnOnPending: true, turnOnApprovalId: turnOnResult.approvalId }
                  : turnOnResult
                    ? { turnOnCardError: turnOnResult.error }
                    : {}),
                note: stayedOff
                  ? `${statusPrefix}${turnOnSuffix}${usesText ? ` ${usesText}` : ""} ${multiAccountNote}`
                  : `${statusPrefix} ${usesText} ${multiAccountNote}`,
              });
            }

            // (b) CUSTOM endpoint: name + baseUrl, live model discovery.
            const name = textFromUnknown(params.name ?? "").trim();
            if (!name) {
              return err(
                "invalid_params",
                "connect needs `provider` (a known id from action=available) or `name`+`baseUrl` (a custom endpoint).",
              );
            }
            if (!textFromUnknown(params.baseUrl ?? "").trim()) {
              return err("invalid_params", "connect (custom endpoint) needs baseUrl.");
            }
            const conn = normalizeConnection(params);
            if (!conn.id) {
              return err("invalid_params", "name did not yield a usable id.");
            }
            if (conn.isDecisions) {
              return await connectDecisionsEndpoint(
                conn,
                { models: params.models, judgementApi: params.judgementApi, rank: params.rank },
                {
                  credentialRef: parsedCredentialRef.ref,
                  label,
                  projectId,
                  requestedBy,
                },
                keyLink,
                { ctx: turnOnCtx, deps: ctx?.turnOnCard },
              );
            }
            const custom = await withLoopbackGateway(async (client) => {
              const r = await connectWithRouterReplaceConfirm({
                toolParams: params,
                ctx: keyLinkCtx,
                request: (replaceExtra) =>
                  connectWithKeyLinkConfirm({
                    ...keyLink,
                    request: (extra) =>
                      client.request<{
                        profileId?: string;
                        providerStayedOff?: boolean;
                        accountStayedOff?: boolean;
                        chatHeldForTrial?: true;
                      }>("providers.connect", {
                        ...(keyLinkCtx.sessionKey ? { requestedFrom: keyLinkCtx.sessionKey } : {}),
                        ...(keyLinkCtx.runId ? { requestedRunId: keyLinkCtx.runId } : {}),
                        ...extra,
                        ...replaceExtra,
                        provider: {
                          id: conn.id,
                          type: conn.type,
                          api: conn.api,
                          baseUrl: conn.baseUrl,
                          discovery: true,
                        },
                        credentialRef: parsedCredentialRef.ref,
                        ...(label ? { profileLabel: label } : {}),
                        ...(projectId ? { projectId } : {}),
                        ...(requestedBy ? { requestedBy } : {}),
                        holdBillingUses: true,
                      }),
                  }),
              });
              // Flush so the live-discovered model list surfaces in the catalogue
              // + pickers immediately, like the Settings UI connect path.
              await client.request("models.flushCaches", {}).catch(() => {});
              const profileId = r?.profileId ?? `${conn.id}:${label || "default"}`;
              return {
                profileId,
                providerStayedOff: r?.providerStayedOff === true,
                accountStayedOff: r?.accountStayedOff === true,
                heldForTrial: r?.chatHeldForTrial === true,
                usedFor: await readUsedFor(client, profileId),
              };
            });
            const customTurnOn =
              custom.providerStayedOff || custom.accountStayedOff
                ? await askOperatorToTurnOnAfterConnect(
                    {
                      providerId: conn.id,
                      profileId: custom.profileId,
                      providerStayedOff: custom.providerStayedOff,
                      accountStayedOff: custom.accountStayedOff,
                      savedKind: "key",
                    },
                    turnOnCtx,
                    ctx?.turnOnCard,
                  )
                : undefined;
            const customStayedOff = custom.providerStayedOff || custom.accountStayedOff;
            const customCards = await askAboutHeldUses(custom, params.reason);
            const customUsesText = usesAfterConnectNote(custom, customCards);
            const customTurnOnSuffix = customTurnOn ? ` ${customTurnOn.note}` : "";
            return ok({
              id: conn.id,
              profile: custom.profileId,
              baseUrl: conn.baseUrl,
              api: conn.api,
              ...(custom.usedFor ? { usedFor: custom.usedFor.rows, stepOpen: custom.usedFor.stepOpen } : {}),
              ...customCards,
              ...(custom.providerStayedOff ? { providerStayedOff: true } : {}),
              ...(custom.accountStayedOff ? { accountStayedOff: true } : {}),
              ...(customTurnOn?.ok
                ? { turnOnPending: true, turnOnApprovalId: customTurnOn.approvalId }
                : customTurnOn
                  ? { turnOnCardError: customTurnOn.error }
                  : {}),
              note: customStayedOff
                ? `Saved the key (caches flushed).${customTurnOnSuffix}${customUsesText ? ` ${customUsesText}` : ""}`
                : `Connected. The model list is discovered live and appears right away (caches flushed). ${customUsesText}`,
            });
          }
          case "set_order":
            return await withLoopbackGateway(
              async (client) => await executeSetOrder(client, params, { sandboxed: ctx?.sandboxed === true }),
            );
          case "used_for": {
            // What an account is used for, kind by kind: the rows its Used for panel on the Accounts page draws.
            const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
            const provider = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
            if (!profileId && !provider) {
              return err(
                "invalid_params",
                "used_for needs `profileId` (one account, from action=list) or `provider` (every account of it).",
              );
            }
            const answers = await withLoopbackGateway(async (client) => {
              const accounts = profileId
                ? [{ id: profileId }]
                : (
                    (await client.request<{ providers?: Array<Record<string, unknown>> }>("onboard.status", {}))
                      ?.providers ?? []
                  ).filter(
                    (account) =>
                      account.source === "profile" &&
                      typeof account.id === "string" &&
                      String(account.provider).toLowerCase() === provider,
                  );
              return await Promise.all(accounts.map(async (account) => askUsedFor(client, String(account.id))));
            });
            const failed = answers.flatMap((answer) => ("failed" in answer ? [answer.failed] : []));
            const read = answers.filter((answer): answer is AccountUsedFor => !("failed" in answer));
            if (read.length === 0) {
              return failed.length > 0 && !failed.every((reason) => reason.includes("unknown provider account"))
                ? err("providers_failed", `The runtime could not say what it is used for: ${failed.join("; ")}`)
                : err(
                    "not_found",
                    profileId
                      ? `No account "${profileId}". Use action=list to see the account ids.`
                      : `No stored account of provider "${provider}". Use action=list to see what is connected.`,
                  );
            }
            const modelsOff = modelsOffNote(read);
            return ok({
              ...(modelsOff ? { modelsOffNote: modelsOff } : {}),
              accounts: read,
              ...(failed.length > 0 ? { unanswered: failed } : {}),
              note: `Each row is one kind the account serves, exactly as its Used for panel on the Accounts page (${PROVIDERS_PAGE}) shows it: \`label\` names the kind, \`billing\` says how that use bills, and \`routable\` says whether Arc uses the account for it by itself ("used automatically") or only when it is picked on purpose (\`place\` not_routable). \`canBill\` marks a use that can add to a bill. While \`stepOpen\`, the last step of adding the account is still open: a \`held\` use can bill and stays off until the operator confirms that step, and \`proposed\` is what the step proposes. \`planInUse\` names a plan whose models run on this key and are used automatically, while the key's other models, which bill per use, still need the operator's OK on the Accounts page. Answer from these rows. Where a kind comes in its order, and its single models, are on that kind's own page (models action=list kind=<kind>).`,
            });
          }
          case "use_for":
            return await executeUseFor(params, {
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
              operatorDeviceTurn: ctx?.operatorDeviceTurn,
              sandboxed: ctx?.sandboxed === true,
            });
          case "use_reset":
            return await executeUseReset(params, {
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
              agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
              sandboxed: ctx?.sandboxed === true,
              ...(ctx?.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
            });
          case "account_use":
            return await executeAccountUse(params, {
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
              agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
              ...(ctx?.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
              sandboxed: ctx?.sandboxed === true,
            });
          case "agent_use":
            return await executeAgentUse(params, {
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              runId: ctx?.operatorDeviceTurn?.runId ?? "",
              agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
              ...(ctx?.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
              sandboxed: ctx?.sandboxed === true,
            });
          case "retarget":
            return await executeRetarget(
              params,
              {
                sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
                runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
                agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
                sandboxed: ctx?.sandboxed === true,
              },
              liveRetargetStores(),
            );
          case "set_billing":
            return await executeSetBilling(params, {
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
              agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
              sandboxed: ctx?.sandboxed === true,
              ...(ctx?.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
            });
          case "connect_router":
            return await executeConnectRouter(
              params,
              {
                sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
                runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
                agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
                sandboxed: ctx?.sandboxed === true,
                ...(ctx?.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
              },
              ctx?.turnOnCard ? { turnOnCard: ctx.turnOnCard } : undefined,
            );
          case "name_router_accounts":
            return await executeNameRouterAccounts(params, {
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
              agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
              sandboxed: ctx?.sandboxed === true,
            });
          case "link_router_key":
            return await executeLinkRouterKey(params, {
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
              agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
              sandboxed: ctx?.sandboxed === true,
            });
          case "sign_in":
          case "sign_in_status": {
            const signInCtx = {
              accountsPage: PROVIDERS_PAGE,
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              ...(keyLinkCtx.runId ? { runId: keyLinkCtx.runId } : {}),
              ...(ctx?.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
              sandboxed: ctx?.sandboxed === true,
            };
            return action === "sign_in"
              ? await executeSignIn(params, signInCtx)
              : await executeSignInStatus(params, signInCtx);
          }
          case "set_place": {
            const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
            const place = typeof params.place === "string" ? params.place.trim() : "";
            if (!profileId || !["routable", "not_routable"].includes(place)) {
              return err(
                "invalid_params",
                "set_place needs `profileId` (an account id from action=list), `place` ('routable' or 'not_routable') and `kind` (chat when left out).",
              );
            }
            const kindRaw = typeof params.kind === "string" && params.kind.trim() ? params.kind.trim() : "chat";
            // An account's own uses only: a call's lists are its Live calls use (canon `accountUseOf`).
            if (!isRoutingKind(kindRaw) || !ACCOUNT_USE_KINDS.includes(kindRaw)) {
              return err("invalid_params", `kind is one of ${ACCOUNT_USE_KINDS.join(", ")}.`);
            }
            const kind: RoutingKind = kindRaw;
            const kindWords = ROUTING_KIND_LABELS[kind];
            if (place === "routable") {
              // Moving an account up makes a use that can bill automatic: an agent's choice outside routing, through
              // the one gate (agents/agent-model-choice.ts). The one exception is chat, through the grant only the
              // notice's chat holds.
              const grant = typeof params.grant === "string" ? params.grant.trim() : "";
              const useFor = async () =>
                await executeUseFor(
                  { profileId, kinds: [kind], reason: params.reason },
                  {
                    sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
                    agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
                    operatorDeviceTurn: ctx?.operatorDeviceTurn,
                    sandboxed: ctx?.sandboxed === true,
                  },
                );
              // Nor does the grant end the operator's free trial: the card asks them, and says so.
              const endsTrial =
                kind === "chat" &&
                grant !== "" &&
                (await withLoopbackGateway(async (client) => {
                  const answer = await client.request<{ chatEndsTrial?: true }>("providers.usedFor", { profileId });
                  return answer?.chatEndsTrial === true;
                }).catch(() => false));
              if (kind !== "chat" || !grant || endsTrial) {
                return await useFor();
              }
              try {
                await withLoopbackGateway(async (client) =>
                  client.request("providers.redeemPlaceGrant", { profileId, grant }),
                );
              } catch (error) {
                // The account's last step is open: the operator answers that, on the card use_for raises.
                const usedFor = await withLoopbackGateway(async (client) => await readUsedFor(client, profileId));
                if (usedFor?.stepOpen) {
                  return await useFor();
                }
                return err(
                  "operator_only",
                  `The grant does not cover this account (${error instanceof Error ? error.message : "refused"}). The operator makes a key used automatically with the notice's button or on the Accounts page (${PROVIDERS_PAGE}).`,
                );
              }
              return ok({
                profileId,
                kind,
                place,
                note: "Arc may now pick this account by itself for chat and fail over to it, in the account order. It applies from the next turn.",
              });
            }
            const moved = await withLoopbackGateway(async (client) => {
              const written = await client.request<{ clearedAllowed?: string[] }>("providers.setAccountPlace", {
                profileId,
                kind,
                place,
              });
              return { clearedAllowed: written?.clearedAllowed ?? [], usedFor: await readUsedFor(client, profileId) };
            });
            const cleared = moved.clearedAllowed;
            return ok({
              profileId,
              kind,
              place,
              ...(cleared.length > 0 ? { clearedAllowed: cleared } : {}),
              ...(moved.usedFor ? { usedFor: moved.usedFor.rows } : {}),
              note: `Arc will no longer pick this account by itself for ${kindWords} or fail over to it. It still serves when chosen on purpose: the operator's own pick, and an agent's pin or one call only once the operator says yes. It applies from the next call.${
                cleared.length > 0
                  ? ` It was the provider's last account on for ${kindWords}, so the ${cleared.length} model${cleared.length === 1 ? "" : "s"} allowed one by one from it ${cleared.length === 1 ? "is" : "are"} switched off too: ${cleared.join(", ")}.`
                  : ""
              }`,
            });
          }
          case "disconnect":
            return await withLoopbackGateway(
              async (client) =>
                await executeDisconnect(
                  params,
                  {
                    sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
                    runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
                    agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
                    sandboxed: ctx?.sandboxed === true,
                  },
                  client,
                ),
            );
          case "use_plan":
            if (ctx?.sandboxed === true) {
              return err("sandboxed", "providers action=use_plan is not available to a sandboxed session.");
            }
            return await withLoopbackGateway(
              async (client) =>
                await executeUsePlan(
                  params,
                  {
                    sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
                    runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
                    sandboxed: ctx?.sandboxed === true,
                  },
                  client,
                ),
            );
          case "cooldowns": {
            const cooldowns = await withLoopbackGateway(async (client) => {
              const payload = await client.request<{ cooldowns?: unknown[] }>("cooldowns.list", {});
              return payload?.cooldowns ?? [];
            });
            return ok({
              // A sandboxed caller gets no account name, nor an id tail that may name the person: its label is the
              // account id, which the sandbox answer then shows as a stand-in (`sandboxed-profile-ids.ts`).
              cooldowns: ctx?.sandboxed === true ? cooldowns.map(labelCooldownById) : cooldowns,
              note: "Active cooldowns: `scope=account` means routing is skipping the whole account until `until`; `scope=model` means only the listed `models` are cooling on that account while its other models remain routable. Lift one early with action=clear_cooldown + that row's profileId.",
            });
          }
          case "clear_cooldown": {
            // One account (profileId) or deliberately the whole provider. The
            // runtime's clear-by-provider branch wipes every sibling account's
            // backoff state, so a profileId must never be sent as `provider`:
            // it matches no provider id and clears nothing while looking ok.
            const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
            const providerId = typeof params.provider === "string" ? params.provider.trim() : "";
            if (!profileId && !providerId) {
              return err(
                "invalid_params",
                "clear_cooldown needs `profileId` (one account, from action=cooldowns) or `provider` (lifts EVERY account of that provider).",
              );
            }
            if (!profileId && providerId.includes(":")) {
              return err(
                "invalid_params",
                `'${providerId}' looks like an account id, not a provider id. Pass it as profileId to lift that one account; \`provider\` takes a bare provider id and lifts every account of it.`,
              );
            }
            // Never trust or forward an agent-supplied `confirmSharedRouter` boolean over loopback:
            // remote/shared router cooldown resets require a real operator approval card redeemed
            // via a scoped, server-verified one-shot token.
            type CooldownClearHold = {
              profileId: string;
              routerStillHolding: boolean;
              retryAt?: number;
              note?: string;
              requiresConfirm?: boolean;
              upstreamNotChecked?: boolean;
            };
            type CooldownClearResponse = {
              ok?: boolean;
              cleared?: string[];
              routerHolds?: CooldownClearHold[];
            };
            const baseClearPayload = profileId ? { profileId } : { provider: providerId };
            let cleared = await withLoopbackGateway(async (client) =>
              client.request<CooldownClearResponse>("cooldowns.clear", baseClearPayload),
            );
            let routerHolds = Array.isArray(cleared?.routerHolds) ? cleared.routerHolds : [];
            const confirmProfileIds = routerHolds
              .filter((hold) => hold.requiresConfirm === true)
              .map((hold) => hold.profileId);
            let approvalOutcome: "yes" | "no" | "expired" | "busy" | "unavailable" | undefined;
            if (confirmProfileIds.length > 0) {
              const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey.trim() : "";
              if (!sessionKey) {
                approvalOutcome = "unavailable";
              } else {
                const accountList = confirmProfileIds.join(", ");
                approvalOutcome = await raiseTakeOnApprovalCard({
                  line: `Clear cooldown on upstream router for ${accountList} (briefly disables and re-enables the account on the router)?`,
                  turn: ctx?.operatorDeviceTurn ?? { sessionKey, ...(requestedBy ? { agentId: requestedBy } : {}) },
                  ...(requestedBy ? { agentId: requestedBy } : {}),
                });
                if (approvalOutcome === "yes") {
                  const { token } = issueSharedRouterClearApproval({ profileIds: confirmProfileIds });
                  cleared = await withLoopbackGateway(async (client) =>
                    client.request<CooldownClearResponse>("cooldowns.clear", {
                      ...baseClearPayload,
                      sharedRouterApprovalToken: token,
                    }),
                  );
                  routerHolds = Array.isArray(cleared?.routerHolds) ? cleared.routerHolds : [];
                }
              }
            }
            const stillHolding = routerHolds.some((hold) => hold.routerStillHolding === true);
            const stillNeedsConfirm = routerHolds.some((hold) => hold.requiresConfirm === true);
            const upstreamNotChecked = routerHolds.some((hold) => hold.upstreamNotChecked === true);
            const scopeWords = profileId ? "that account" : "every account of that provider";
            let note: string;
            if (stillNeedsConfirm) {
              if (approvalOutcome === "busy") {
                note = `Arc cleared its own cooldowns for ${scopeWords}, but its upstream router still holds it. ${TAKE_ON_CARD_BUSY}`;
              } else if (approvalOutcome === "no") {
                note = `Arc cleared its own cooldowns for ${scopeWords}, but the operator declined resetting the upstream router hold (see routerHolds).`;
              } else if (approvalOutcome === "expired") {
                note = `Arc cleared its own cooldowns for ${scopeWords}, but the operator approval card for resetting the upstream router hold expired (see routerHolds).`;
              } else {
                note = `Arc cleared its own cooldowns for ${scopeWords}, but resetting the upstream router hold requires direct operator approval (use Admin -> Accounts & Pools or retry from an operator chat).`;
              }
            } else if (stillHolding) {
              note = `Arc cleared its own cooldowns for ${scopeWords}, but the upstream router is still holding it (see routerHolds).`;
            } else if (upstreamNotChecked) {
              note = `Arc cleared its own cooldowns for ${scopeWords}, but the upstream router adapter has no cooldown-clear hook so upstream router state was not checked (see routerHolds).`;
            } else if (profileId) {
              note =
                "Cooldown lifted for that account only. The router will route to it again; it re-cools automatically if it is still over its limit.";
            } else {
              note =
                "Cooldown lifted for EVERY account of that provider. Each re-cools automatically if it is still over its limit; to lift a single account next time, pass profileId from action=cooldowns.";
            }
            return ok({
              ...(profileId ? { profileId } : { provider: providerId }),
              ...(routerHolds.length > 0 ? { routerHolds } : {}),
              ...(approvalOutcome && approvalOutcome !== "yes" ? { approvalRequired: true, approvalOutcome } : {}),
              note,
            });
          }
          case "test": {
            // The Accounts page's Test, on one account: the provider decides how it is tested (providers.testAccount).
            const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
            const named = typeof params.provider === "string" ? params.provider.trim() : "";
            // An account id is `<provider>:<label>`, so it names its provider when the call does not.
            const providerId = named || (profileId.includes(":") ? profileId.slice(0, profileId.indexOf(":")) : "");
            if (!providerId) {
              return err(
                "invalid_params",
                "test needs `profileId` (an account from action=list) or `provider` (tests the account that would serve it now).",
              );
            }
            const result = await withLoopbackGateway(async (client) => {
              const payload = await client.request<{ result?: unknown }>("providers.testAccount", {
                provider: providerId,
                ...(profileId ? { account: profileId } : {}),
              });
              return payload?.result;
            });
            return ok({
              result,
              note: "`method` says which test ran (via chat: a one-line chat with the cheapest chat model; via own: the provider's own key check or cheapest call; via address: only that its address answers, which proves nothing about the key). `ok`, `detail` and `latencyMs` say what it found; a failure's `reason` (auth, billing, rate_limit, timeout, unreachable, unavailable, failed) and `message` are the provider's own words, the key struck out. Tell the operator which test ran and what it said, and quote the provider's words for a failure rather than guessing a cause.",
            });
          }
          default:
            return err("invalid_action", `Unknown action: ${action}`);
        }
      } catch (e) {
        if (e instanceof KeyLinkAnswer || e instanceof RouterReplaceAnswer) {
          return e.result;
        }
        return err("providers_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
  // A sandboxed caller sees stand-ins for account ids that may name the person, and its stand-ins map back here.
  const run = tool.execute;
  return {
    ...tool,
    execute: async (id: string, params: Record<string, unknown>) => {
      if (ctx?.sandboxed !== true) {
        return await run(id, params);
      }
      // A connect stores the key under `<provider>:<label>` and the same label replaces that key: a sandboxed caller
      // may use only `default` or `account-<n>`, so it can never reach an account it was shown only as a stand-in, nor
      // an opaque `acct-<8 hex>` OAuth account by its id.
      if (params.label !== undefined && !SANDBOXED_CONNECT_LABEL_RE.test(profileLabelSlug(params.label))) {
        return err(
          "invalid_params",
          "A sandboxed session connects under label 'default' or 'account-<n>' only (or leaves label out).",
        );
      }
      return await runWithSandboxedProfileIds(
        params,
        PROVIDERS_PROFILE_ID_PARAMS,
        async (mapped) => await run(id, mapped),
        refuseUnknownAccount,
      );
    },
  };
}
