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
import { PLAYER_ONE_PLAN_PROVIDER_ID } from "../../canon/player-one-plans.js";
import { ACCOUNT_USE_KINDS, isRoutingKind, ROUTING_KIND_LABELS, type RoutingKind } from "../../canon/routing-kinds.js";
import { JUDGEMENT_APIS } from "../../catalog/catalogue-format.js";
import { curatedProviderBillingFacts } from "../../catalog/curated-models.js";
import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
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
import { getKnownProvider, isUserAddressProvider, resolveKnownProviderRegion } from "../providers/known-providers.js";
import { liveRetargetStores } from "../providers/retarget/stores.js";
import { readAccountUsage } from "./account-usage-load.js";
import { modelRoutingKey, type RoutingUnavailableModel } from "./model-routing-status.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { executeAgentUse } from "./providers-agent-use.js";
import { executeDisconnect } from "./providers-disconnect.js";
import { connectWithKeyLinkConfirm, KeyLinkAnswer, type KeyLinkToolContext } from "./providers-key-link.js";
import { withMachineSignInLine } from "./providers-machine-sign-in.js";
import { executeRetarget } from "./providers-retarget.js";
import { routerAccountsForAgent } from "./providers-router-accounts.js";
import { executeLinkRouterKey } from "./providers-router-key.js";
import { withoutAccountEmails } from "./providers-sandbox-emails.js";
import { executeSetBilling } from "./providers-set-billing.js";
import { executeSignIn, executeSignInStatus } from "./providers-sign-in.js";
import { executeUseFor } from "./providers-use-for.js";
import { executeUsePlan } from "./providers-use-plan.js";
import { CALL_CONFIRM_PROPERTIES } from "./registry/tool-schemas.js";
import { OUTSIDE_ROUTING_TOOL_RULE } from "./routing-row-words.js";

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

/** Where the operator finishes adding an account and switches a use on: the Accounts page, each account's Used for. */
const PROVIDERS_PAGE = "/admin/accounts";

/** One row of `providers.usedFor`, as the runtime answers it. */
type UsedForRow = {
  kind: string;
  place: string;
  routable: boolean;
  phrase: string;
  canBill: boolean;
  proposed?: string;
  held?: true;
  reason?: string;
  /** The models of this provider the operator turned off for the kind, on the kind's page: they serve nothing there. */
  turnedOff?: string[];
  /** Why a use is off: held by the last step, needs_ok (it bills and waits for the operator's yes), plan_covers, placed_off. */
  why?: string;
  /** The operator's yes to this use, when recorded: who, when (ms), from where and how it billed then. */
  allowed?: { by: string; at: number; via: string; phrase: string };
};

/** An account's Used for answer, as the Accounts page draws it. */
export type AccountUsedFor = {
  profileId: string;
  /** The last step of adding the account is open: its uses that can bill are held off until the operator confirms them. */
  stepOpen: boolean;
  rows: Array<Omit<UsedForRow, "allowed"> & { label: string; billing: string; allowed?: AllowedAnswer }>;
};

/** The operator's yes as an agent reads it: who said it, on which day, and from where. */
type AllowedAnswer = { by: string; on: string; via: string };

function allowedAnswer(allowed: UsedForRow["allowed"]): AllowedAnswer | undefined {
  return allowed && Number.isFinite(allowed.at)
    ? { by: allowed.by, on: new Date(allowed.at).toISOString(), via: allowed.via }
    : undefined;
}

/**
 * What an account is used for, kind by kind: the runtime's own rows
 * (`providers.usedFor`, the answer the Accounts page draws), each with the
 * page's words for its kind and for how it bills. Nothing is derived here.
 * `failed` carries the runtime's refusal or error, word for word.
 */
async function askUsedFor(
  client: LoopbackGatewayClient,
  profileId: string,
): Promise<AccountUsedFor | { failed: string }> {
  try {
    const answer = await client.request<{ stepOpen?: boolean; rows?: UsedForRow[] }>("providers.usedFor", {
      profileId,
    });
    return {
      profileId,
      stepOpen: answer?.stepOpen === true,
      rows: (answer?.rows ?? []).map(({ allowed, ...row }) => {
        const yes = allowedAnswer(allowed);
        return {
          ...row,
          label: isRoutingKind(row.kind) ? ROUTING_KIND_LABELS[row.kind] : row.kind,
          billing: isBillingPhrase(row.phrase) ? BILLING_PHRASE_LABELS[row.phrase] : row.phrase,
          ...(yes ? { allowed: yes } : {}),
        };
      }),
    };
  } catch (error) {
    return { failed: error instanceof Error ? error.message : String(error) };
  }
}

/** The same, for an answer that reads well without it (a list, a connect): undefined when the runtime could not say. */
async function readUsedFor(client: LoopbackGatewayClient, profileId: string): Promise<AccountUsedFor | undefined> {
  const answer = await askUsedFor(client, profileId);
  return "failed" in answer ? undefined : answer;
}

/** One line on what a just-connected account does now, from its Used for rows. */
function connectedUsesNote(usedFor: AccountUsedFor | undefined): string {
  if (!usedFor) {
    return `What it is used for could not be read just now: ask providers(action=used_for) before telling the operator. A new account's uses that can bill start off until the operator says yes, on the card providers(action=use_for) raises in this chat or in the last step on its row on the Accounts page (${PROVIDERS_PAGE}).`;
  }
  const named = (rows: AccountUsedFor["rows"]) => rows.map((row) => `${row.label} (${row.billing})`).join(", ");
  const on = usedFor.rows.filter((row) => row.routable);
  const held = usedFor.rows.filter((row) => !row.routable && row.held === true);
  const off = usedFor.rows.filter((row) => !row.routable && row.held !== true);
  const parts = [on.length > 0 ? `Used automatically now: ${named(on)}.` : "Nothing of it is used automatically yet."];
  if (held.length > 0) {
    parts.push(`Held off until the operator confirms them, because they can bill: ${named(held)}.`);
  }
  if (off.length > 0) {
    parts.push(`Only when picked: ${named(off)}.`);
  }
  if (held.length > 0 || off.length > 0) {
    parts.push(
      `When the operator wants it used for these, call providers(action=use_for, profileId, kinds): a use that cannot bill is switched on at once, and one that can bill raises a card in this chat with its terms, Allow and Not now. Offer that rather than sending them to the Accounts page (${PROVIDERS_PAGE}), where the same last step is offered on the account's row. Never switch on a use that can bill any other way.`,
    );
  }
  return parts.join(" ");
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
        client.request<{ profileId?: string }>("providers.connect", {
          ...extra,
          provider: {
            id: conn.id,
            type: DECISIONS_ENDPOINT_TYPE,
            baseUrl: conn.baseUrl,
            enabled: true,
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
    const usedFor = await readUsedFor(client, profileId);
    return ok({
      id: conn.id,
      profile: profileId,
      baseUrl: conn.baseUrl,
      models: models.value,
      judgementApi: wire,
      ...(rank !== undefined ? { rank } : {}),
      ...(usedFor ? { usedFor: usedFor.rows, stepOpen: usedFor.stepOpen } : {}),
      note: `Connected as a decisions endpoint. ${connectedUsesNote(usedFor)} Once it is on for decisions, the decide tool uses ${conn.id}/${models.value[0]} unless a built-in decision model provider is connected or the operator picks another on Admin > Decision Models, and falls back through its other models in the order given. The key is not checked until the first call: try a small decide call naming model "${conn.id}/${models.value[0]}".`,
    });
  });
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
}) {
  const requestedBy = typeof ctx?.agentId === "string" && ctx.agentId.trim() ? ctx.agentId.trim() : undefined;
  const keyLinkCtx: KeyLinkToolContext = {
    ...(requestedBy ? { agentId: requestedBy } : {}),
    ...(typeof ctx?.sessionKey === "string" ? { sessionKey: ctx.sessionKey } : {}),
    runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
    sandboxed: ctx?.sandboxed === true,
  };
  return {
    name: "providers",
    label: "Connect AI providers (discover models + link a Vault key)",
    description:
      "Connect an AI provider by a native credentialRef: any active, permanent API-key item in the Vault, whether captured with a secret field or already there (oc_vault search returns its `ref`); linking reads no value. An existing key goes only to its provider's own endpoints; a custom endpoint takes a key captured for it. Never accept, request, resolve, or forward a raw key or legacy vault: token. action=list (default): connected providers, individual accounts (each with `usage`: every usage value held for it, such as its 5h and weekly windows' used percent and reset, limits reached, extra usage, balance, the reading's age and any refresh issue or cooldown), failover order, active router issues, models currently skipped by automatic routing, and each account's `usedFor`: a row for each kind it serves (`label`: Chat, Decisions, Web search, Making images, Describing images, Describing video, Reading PDFs, Transcription, Spoken replies, Live calls, Embeddings), saying how that use bills (`billing`: In your plan, Included, Free, Pay per use, or Plan, can cost extra) and whether Arc uses the account for it by itself (`routable`, used automatically) or only when it is picked, exactly as the account's Used for panel on the Accounts page shows it, plus `turnedOff`: the provider's models the operator turned off for that kind on its page, which serve nothing there. action=used_for (profileId, or provider for each of its accounts): those rows alone; answer 'what is this key used for?' from them, never from your own reading of the account. action=available: every installed provider type plus a custom OpenAI-compatible/Ollama option. action=discover: given baseUrl (+ optional credentialRef, apiType), fetch a custom endpoint's live model list inside the gateway provider boundary and report any matching automatic-routing skips. With provider 'player-one-provider' and no baseUrl, discover instead asks the platform which Player One AI plans this install has (Player One Cloud only) and brings their accounts in line; a plan's model shows as Player One AI. action=use_plan (planId) brings Player One AI back on a plan the operator removed (one discover lists with account 'removed'); since they removed it on purpose, it asks you to confirm first. DECISION MODELS: a decisions server for a vendor with no provider here connects as a custom endpoint with apiType='decisions' and `models` (the decision model ids it serves; the first is its default, the rest its fallbacks in order); `judgementApi` names the wire it speaks (OpenAI's Decisions API, POST {base}/decisions, unless given), and `rank` where it stands among the built-in fallback decision models (left out: ahead of them all). The decide tool then uses it, after any built-in decision model provider's leading model. It never takes chat. action=connect: link a Vault key by its ref. For a known provider pass `provider`; for a custom endpoint pass `name` + `baseUrl`. MULTIPLE ACCOUNTS: use a distinct `label`; the same label replaces only that account binding. A NEW account you connect starts with every use that can bill off (held) until the operator says yes to it; linking a key to an existing label keeps the places that account had. The answer lists its uses as they stand and which are held. action=use_for (profileId, or provider with one account; kinds: the routing kinds to use it for automatically, left out: what the last step of adding it proposes; reason: one sentence for the card) finishes that setup in the chat: a use that cannot bill is switched on at once; one that can bill raises a card in this chat showing the account, the kinds, how it bills, a typical cost, what it receives and the provider's terms and data pages, with Allow and Not now, and nothing changes until Allow, which writes exactly what the last step writes. You are told the answer in the chat. Offer it when the operator wants a paying account used, rather than sending them to the Accounts page; never switch on a use that can bill any other way. action=set_order changes per-provider account priority. action=set_place sets one account's (profileId) place for one kind (`kind`, chat when left out): routable (used automatically: Arc picks it by itself for the kind and fails over to it, in the account order) or not_routable (only when picked: never picked or failed over to, still used when chosen on purpose, such as a pin or a call that names the model). A place is decided ONCE for each kind, when the account is added (a key beside a plan that covers the kind starts only when picked), and nothing re-evaluates it later. The chat row of `list` also says `routable` and, when it is not, `notRoutableReason`; `place` is what is stored. If nothing used automatically serves, the chat reads Select a model and a job fails with a card naming the fix. Moving an account DOWN for a kind is yours to do; when it was the provider's last account on for the kind, the models allowed one by one from it are switched off too, and the answer names them. Moving one UP is use_for for that one kind (a use that can bill asks on the card); the one other way is chat, with the `grant` the notice's Make them routable button puts in the chat it opens. Never invent or repeat a grant. action=disconnect removes a connected provider. When harness agents, cron jobs, chats, routing chains or settings still name it, it asks to confirm and names them with counts: retarget them first, or confirm to disconnect anyway. Disconnecting Player One Provider while it holds Player One AI's plan accounts asks to confirm too, since Player One AI may be the only AI. action=test (profileId, or provider for the account that would serve now) runs Test on that one account, the same test as Test on the Accounts page: a one-line chat with the provider's cheapest chat model, else the provider's own key check or cheapest call (a 1-result Brave search, Tavily's usage), else a check that its address answers; the answer says which test ran and what it found, or why it failed in the provider's own words. A chat or search test can cost a fraction of a cent. action=cooldowns lists active cooldowns; action=clear_cooldown lifts one account (profileId from the cooldowns rows) or, given a bare provider id, every account of that provider. An account the operator has switched OFF shows `disabled` on its `list` row: this tool can SEE that state but CANNOT change it, and there is no action that does -- switching an account on or off is the operator's, in Admin → Accounts. Say so rather than implying you can do it. OAuth/subscription providers still require Admin → Accounts, with one exception: GitHub Copilot's Sign in with GitHub. action=sign_in (provider 'github-copilot'; profileId to sign an account back in), from the operator's own chat only, puts a card in this chat with GitHub's code and page: they enter the code on GitHub and approve Arc there, which only they can do, and Arc stores the account by itself. You never see a token, and never write a code or a link yourself. action=sign_in_status (signInId from sign_in) says whether it is waiting, done (with the GitHub login, the account's profileId and uses), declined, expired or failed. action=agent_use (profileId, allowed) sets a sign-in account's \"Let my agents use it\" switch, its `agentUse` on `list`: off, its coding-harness agents take work only from a person's own chat with them. Main/owner only. action=retarget (provider: the old connection, to: the one to move onto) moves every place that names the old connection onto the new one: routing chains and the default, the provider order, harness pools, pinned chats and their accounts, 1p.json model settings. The first call is the dry run (dryRun: true for it alone): it lists each reference and what it becomes, and what is kept (the old connection and its accounts, for disconnect after). Show it to the operator before you apply it. action=link_router_key (vaultItem: the `ref` oc_vault search returns; provider: the router, cliproxy when left out) makes a Vault item the owner already holds a CLIProxyAPI router's management key, which turns on its usage in the header and its panel; it asks to confirm, and never reads or shows the key. action=set_billing (profileId: a router or custom account; billing: pay_per_use, flat_rate, free, or not_set to clear it; modelId: for one model only; clearModelOverrides: true drops every per-model setting) sets how it bills, as its billing setting on Accounts does. Pay per use and Not set ask you to confirm. Flat rate and Free stop it counting as able to bill (no approval cards or billing holds, cost reads zero), so they raise a card in this chat for the operator's Allow, and nothing changes before it. Billing never switches a use on or off. " +
      OUTSIDE_ROUTING_TOOL_RULE,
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
            "retarget",
            "link_router_key",
            "set_billing",
            "use_plan",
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
            "set_place: where to put the account (profileId) for one kind. 'routable' (used automatically): Arc may pick it by itself for the kind and fail over to it; the operator's, except for chat with the notice's grant. 'not_routable' (only when picked): never picked or failed over to for the kind, only when chosen on purpose.",
        },
        kind: {
          type: "string",
          enum: [...ACCOUNT_USE_KINDS],
          description:
            "set_place: the kind the place is for (chat when left out): chat, judgement (Decisions), web-search, image-generation (Making images), image-description (Describing images), video-description, pdf-reading, transcription, spoken-replies, live-voice (Live calls) or embedding (Embeddings).",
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
        reason: {
          type: "string",
          description:
            "use_for, or set_place place='routable': why, in one sentence the operator reads on the card. agent_use: why, in one line.",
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
        allowed: { type: "boolean", description: "agent_use: true lets agents use the account." },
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
            "set_order: the provider's account/profile ids ('<provider>:<label>') in the new priority order (e.g. ['anthropic:default','anthropic:work']); first is tried first. Any omitted account is appended in its current order. Omit `order` entirely to just view the current accounts + order.",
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
            "discover (optional) / connect (required): native VaultRef of an active, permanent API-key item in the Vault: a secret field's capture, or the `ref` oc_vault search returns for a key already there. Raw strings and legacy vault: tokens are invalid.",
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
            "connect (apiType 'decisions'): the decision model ids the endpoint serves, as it names them (e.g. 'typesafe-ai/jev-1.13.0'). The first is the one the decide tool uses unless the operator picks another on Admin > Decision Models.",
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
              const [payload, onboard, health, routing] = await Promise.all([
                client.request<{ providers?: unknown[] }>("providers.list", {}),
                client.request<{
                  providers?: Array<Record<string, unknown>>;
                  accountOrder?: Record<string, string[]>;
                }>("onboard.status", {}),
                client.request<{ issues?: unknown[] }>("providers.health", {}),
                client.request<{ unavailable?: RoutingUnavailableModel[] }>("routing.get", {}),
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
                accountOrder: onboard?.accountOrder ?? {},
                issues: health?.issues ?? [],
                unavailableModels: routing?.unavailable ?? [],
              };
            });
            // Each account's usage as the coordinator holds it now, never waiting on a read.
            const usageOf = readAccountUsage({ refresh: "all" });
            return ok({
              ...result,
              accounts: result.accounts.map((account) => ({
                // A sandboxed session reads no account email (S6, review P2-1), the sign-in line built without it.
                ...withMachineSignInLine(
                  withBillingWords(withAccountKind(ctx?.sandboxed === true ? withoutAccountEmails(account) : account)),
                ),
                usage: usageOf(account),
              })),
              ...routerAccountsForAgent(result.providers, { sandboxed: ctx?.sandboxed === true }),
              note: "`providers` = connected provider rows, each carrying `enabled`. `enabled: false` means the operator switched the WHOLE provider off in Admin → Accounts: nothing routes to it and none of its models can be chosen to run. Its models stay LISTED so the operator can see what is off, so presence in a catalogue or picker is not evidence it is usable -- never report such a provider as live or available. Like an account disable it is deliberate operator intent: not a fault, nothing to repair, and not yours to change -- say it is switched off and point at Admin → Accounts. `accounts` = individual credentials, id '<provider>:<label>', each saying what kind of account it is in `account`: API (an API key, billed per token by the provider), Subscription (a plan or sign-in, not a pay-per-token key) or Included (provided with Player One, at no cost to you). An account the operator has switched OFF carries `disabled` ({until, setAt, note?}); `until: null` means off until they turn it back on, a number means it comes back by itself then. Nothing routes to a disabled account, and that is deliberate operator intent -- not a fault, nothing to repair, and not yours to lift: switching accounts on and off is done by the operator in Admin → Accounts. Report it as off rather than as broken. `issues` names active account failures and recovery actions. `unavailableModels` are skipped by automatic routing; operator_ignored and model_not_found entries remain manually selectable, while not_in_catalog entries do not. A provider with >1 account fails over in `accountOrder`; change that with action=set_order. Each account says how it bills in `billing` and, in `usedFor`, what it is used for: a row for each kind it serves, with how that use bills, whether it is used automatically (`routable`) or only when picked, and, while `stepOpen`, which uses are `held` off until the operator confirms the last step of adding it. A row's `turnedOff` names the provider's models the operator turned off for that kind on the kind's page: the account still serves the kind, those models serve nothing there, named or not, and turning one back on is the operator's, under Turned off on that page. Answer what an account is used for from those rows. A Google Antigravity account (`google-antigravity:<computer>`) is the user's own sign-in in their own Antigravity CLI on one computer, which Arc sends instructions to: its `signIn` line says the computer, the plan, the status (signed in, needs verifying, signed out), that it is used for Antigravity only, and the email, marked when the person told it and nothing checked it. Its `usedFor` is empty, since nothing else in Arc uses it. Its top-level `routable`, `notRoutableReason` and `place` are chat's. Move a kind down with action=set_place. Each account's `usage` is every usage value Arc holds for it: `windows` (each limit, such as 5h or Week, with `usedPercent`, `resetAt` and `resetsIn`, `accountWide` false for a model or feature meter that does not block the account, `full` at 100%), `limitsReached` (limits the provider itself says are used up, with their reset), `extraUsage`, `balance`, `plan`, `readAt`/`age`/`stale`/`freshness` (say the age when stale), `error` and `refreshIssue` (the latest failed read, kept beside the last good figures), and `cooldown`. 'not reported' means the provider gives no such value: never read it as 0. `reported: false` says why there is no reading (no meter for that provider, or none held yet).",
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
              note: "Connectable provider types. For a known one, use provider=<id> with the credentialRef of an API-key item in the Vault (a secret field's capture, or oc_vault search). Add a second account with a different label. connectableByAgent:false means it needs browser sign-in in Admin → Accounts.",
            });
          }
          case "discover": {
            const rawDiscoverBaseUrl = textFromUnknown(params.baseUrl ?? "").trim();
            // Player One AI (A-1201-11): for Player One Provider, discover asks the platform which AI plans this
            // install has and brings their accounts in line (`providers.plans.check`). No address is needed.
            if (!rawDiscoverBaseUrl && textFromUnknown(params.provider ?? "").trim() === PLAYER_ONE_PLAN_PROVIDER_ID) {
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
                  `${textFromUnknown(entry.label ?? knownId)} uses browser sign-in (OAuth) -- I can't complete that from chat. Ask the operator to connect it in Admin → Accounts.`,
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
                const r = await connectWithKeyLinkConfirm({
                  ...keyLink,
                  request: (extra) =>
                    client.request<{ profileId?: string }>("providers.connect", {
                      ...extra,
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
                });
                // Flush so the new provider's models surface in the catalogue +
                // pickers (incl. the image-model list) immediately, exactly like
                // the Settings UI connect path does -- without this the provider
                // only appears after a manual cache flush.
                await client.request("models.flushCaches", {}).catch(() => {});
                const profileId = r?.profileId ?? `${knownId}:${label || "default"}`;
                return { profileId, usedFor: await readUsedFor(client, profileId) };
              });
              return ok({
                provider: knownId,
                profile: res.profileId,
                ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
                ...(res.usedFor ? { usedFor: res.usedFor.rows, stepOpen: res.usedFor.stepOpen } : {}),
                note: `${allowsUserBaseUrl ? "Connected (caches flushed). Models are discovered live from the router." : "Connected (caches flushed, so its models appear in the pickers right away). Models come from the curated catalogue."} ${connectedUsesNote(res.usedFor)} Link another Vault key with a different label to add a second account.`,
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
              );
            }
            const custom = await withLoopbackGateway(async (client) => {
              const r = await connectWithKeyLinkConfirm({
                ...keyLink,
                request: (extra) =>
                  client.request<{ profileId?: string }>("providers.connect", {
                    ...extra,
                    provider: {
                      id: conn.id,
                      type: conn.type,
                      api: conn.api,
                      baseUrl: conn.baseUrl,
                      enabled: true,
                      discovery: true,
                    },
                    credentialRef: parsedCredentialRef.ref,
                    ...(label ? { profileLabel: label } : {}),
                    ...(projectId ? { projectId } : {}),
                    ...(requestedBy ? { requestedBy } : {}),
                    holdBillingUses: true,
                  }),
              });
              // Flush so the live-discovered model list surfaces in the catalogue
              // + pickers immediately, like the Settings UI connect path.
              await client.request("models.flushCaches", {}).catch(() => {});
              const profileId = r?.profileId ?? `${conn.id}:${label || "default"}`;
              return { profileId, usedFor: await readUsedFor(client, profileId) };
            });
            return ok({
              id: conn.id,
              profile: custom.profileId,
              baseUrl: conn.baseUrl,
              api: conn.api,
              ...(custom.usedFor ? { usedFor: custom.usedFor.rows, stepOpen: custom.usedFor.stepOpen } : {}),
              note: `Connected. The model list is discovered live and appears right away (caches flushed). ${connectedUsesNote(custom.usedFor)}`,
            });
          }
          case "set_order": {
            // Reorder a provider's ACCOUNTS (auth-profile failover order) the
            // same way the Settings UI drag does -- providers.setAccountOrder,
            // which writes auth-profiles store.order. resolveAuthProfileOrder +
            // the model-fallback engine read exactly this, so the new order is
            // the order accounts are tried. Account ids come from onboard.status
            // (the per-account view), id '<provider>:<label>'.
            const provider = typeof params.provider === "string" ? params.provider.trim() : "";
            if (!provider) {
              return err(
                "invalid_params",
                "set_order needs `provider` -- the provider whose accounts to reorder (see action=list).",
              );
            }
            const { accounts, accountOrder } = await withLoopbackGateway(async (client) => {
              const payload = await client.request<{
                providers?: Array<Record<string, unknown>>;
                accountOrder?: Record<string, string[]>;
              }>("onboard.status", {});
              return {
                accounts: payload?.providers ?? [],
                accountOrder: payload?.accountOrder ?? {},
              };
            });
            const providerAccounts = accounts.filter(
              (a) => String(a.provider).toLowerCase() === provider.toLowerCase(),
            );
            const accountIds = providerAccounts.map((a) => String(a.id));
            if (accountIds.length === 0) {
              return err(
                "not_found",
                `No accounts found for provider "${provider}". Use action=list to see providers + accounts.`,
              );
            }
            const requested = Array.isArray(params.order)
              ? params.order.map((x) => String(x).trim()).filter(Boolean)
              : null;
            if (!requested || requested.length === 0) {
              return ok({
                provider,
                accounts: providerAccounts,
                currentOrder: accountOrder[provider] ?? accountIds,
                note: "These are the provider's accounts. Call set_order again with `order` = the account ids in the priority you want (first = tried first by the router/fallback engine). One account = nothing to reorder.",
              });
            }
            // Reject unknown ids rather than silently dropping them (a typo would
            // otherwise quietly truncate the failover order).
            const unknown = requested.filter((id) => !accountIds.includes(id));
            if (unknown.length > 0) {
              return err(
                "invalid_params",
                `Unknown account id(s) for ${provider}: ${unknown.join(", ")}. Valid ids: ${accountIds.join(", ")}.`,
              );
            }
            // Append any account the caller omitted, in its current order, so a
            // partial order never drops an account from failover.
            const full = [...requested, ...accountIds.filter((id) => !requested.includes(id))];
            await withLoopbackGateway(async (client) =>
              client.request("providers.setAccountOrder", { provider, order: full }),
            );
            return ok({
              provider,
              order: full,
              note: "Account order saved. The model router + fallback engine now try these accounts in this order. It shows live in Admin → Accounts (no reload).",
            });
          }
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
            return ok({
              accounts: read,
              ...(failed.length > 0 ? { unanswered: failed } : {}),
              note: `Each row is one kind the account serves, exactly as its Used for panel on the Accounts page (${PROVIDERS_PAGE}) shows it: \`label\` names the kind, \`billing\` says how that use bills, and \`routable\` says whether Arc uses the account for it by itself ("used automatically") or only when it is picked on purpose (\`place\` not_routable). \`canBill\` marks a use that can add to a bill. While \`stepOpen\`, the last step of adding the account is still open: a \`held\` use can bill and stays off until the operator confirms that step, and \`proposed\` is what the step proposes. Answer from these rows. Where a kind comes in its order, and its single models, are on that kind's own page (models action=list kind=<kind>).`,
            });
          }
          case "use_for":
            return await executeUseFor(params, {
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
              operatorDeviceTurn: ctx?.operatorDeviceTurn,
            });
          case "agent_use":
            return await executeAgentUse(params, {
              sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
              runId: ctx?.operatorDeviceTurn?.runId ?? "",
              agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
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
              ...(ctx?.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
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
              if (kind !== "chat" || !grant) {
                return await executeUseFor(
                  { profileId, kinds: [kind], reason: params.reason },
                  {
                    sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
                    agentId: typeof ctx?.agentId === "string" ? ctx.agentId : "main",
                    operatorDeviceTurn: ctx?.operatorDeviceTurn,
                  },
                );
              }
              try {
                await withLoopbackGateway(async (client) =>
                  client.request("providers.redeemPlaceGrant", { profileId, grant }),
                );
              } catch (error) {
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
                  },
                  client,
                ),
            );
          case "use_plan":
            return await withLoopbackGateway(
              async (client) =>
                await executeUsePlan(
                  params,
                  {
                    sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
                    runId: (typeof ctx?.runId === "string" && ctx.runId) || ctx?.operatorDeviceTurn?.runId || "",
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
              cooldowns,
              note: "Accounts currently on cooldown (over their usage limit, or rate-limited too often). The router routes around them until each `until` passes; lift one early with action=clear_cooldown + that row's profileId.",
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
            if (profileId) {
              await withLoopbackGateway(async (client) => client.request("cooldowns.clear", { profileId }));
              return ok({
                profileId,
                note: "Cooldown lifted for that account only. The router will route to it again; it re-cools automatically if it is still over its limit.",
              });
            }
            await withLoopbackGateway(async (client) => client.request("cooldowns.clear", { provider: providerId }));
            return ok({
              provider: providerId,
              note: "Cooldown lifted for EVERY account of that provider. Each re-cools automatically if it is still over its limit; to lift a single account next time, pass profileId from action=cooldowns.",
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
        if (e instanceof KeyLinkAnswer) {
          return e.result;
        }
        return err("providers_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
