import {
  catalogueIdOf,
  fallbackProviderDefById,
  providerDefs,
  setupIdForProvider,
  type ProviderDef,
} from "@/components/setup/provider-defs";
import type { MemoryProviderChoice } from "@/gateway/memoryAccountsApi";
import type { BillingPhrase } from "@/lib/billingPhrase";
import { groupsServing, type ProviderGroupId } from "@/lib/provider-groups";
import type { RoutingKind } from "@/lib/provider-kinds";
import type { ConnectableProvider } from "@/lib/providerConnectCards";
import { isPlayerOnePlanProvider } from "./playerOnePlans";

/**
 * The providers the Add an account dialog offers, one card each: the
 * hand-written cards and the catalogue's generic ones (`provider-defs.ts`), then
 * the custom endpoint. Each carries what a new account of it would serve and how
 * it would bill, as the runtime answers on its `providers.available` row
 * (`newAccount`): a sign-in card reads the sign-in's answer, a key card the
 * key's. The groups it sits in follow from what it serves (`provider-groups.ts`).
 */

/**
 * How a card connects: a subscription's sign-in, an API key, an endpoint's address, or a chat with the assistant, who
 * sets the provider's own app up on one of the person's computers (Google Antigravity).
 */
export type ConnectMethod = "sign-in" | "key" | "endpoint" | "assistant";

/** The custom endpoint's card id, which the connect step opens on its address form. */
export const CUSTOM_CHOICE_ID = "custom";

/** Bundled manifest cards whose cardId differs from their stored provider and which have no copy enrichment row. */
const BUNDLED_CARD_STORED_PROVIDER: Readonly<Record<string, string>> = {
  "github-copilot-token": "github-copilot",
};

/**
 * The provider an account added from this card is stored under, when the card alone says so (D-1207 review R2-1,
 * T-1208): resolves through active `defs` (covering bundled and extension `connectCards[]`), then the known card
 * enrichments and aliases (`claude-code` -> `anthropic`, `codex` -> `openai-codex`, `anthropic-api` -> `anthropic`,
 * `openai-api` -> `openai`, `google-api` -> `google`, `xai-api` -> `xai`, `github-copilot-token` -> `github-copilot`).
 * The custom endpoint returns undefined because the person names its provider in the form; unknown means any new account.
 */
export function storedProviderOfChoice(cardId: string, defs?: readonly ProviderDef[]): string | undefined {
  const norm = cardId.trim().toLowerCase();
  if (!norm || norm === CUSTOM_CHOICE_ID || norm.startsWith("memory:")) return undefined;
  const active = defs?.find((def) => def.id.toLowerCase() === norm);
  if (active) return catalogueIdOf(active);
  const fallback = fallbackProviderDefById(norm);
  if (fallback) return catalogueIdOf(fallback);
  return BUNDLED_CARD_STORED_PROVIDER[norm] ?? norm;
}

export interface ProviderChoice {
  /** The card's id, which the connect step opens (`ProviderSetupScreen`'s `initialProviderId`). */
  id: string;
  name: string;
  description: string;
  /** The ProviderLogo key, a logo file of its own, and the initials' colours when there is no logo. */
  logo: { providerId: string; src?: string; colorClass: string };
  method: ConnectMethod;
  /** The kinds a new account would serve, in the canon's order; empty when the runtime did not say. */
  serves: RoutingKind[];
  /** How a new account would bill; left out where the runtime did not say, and for a custom endpoint, which may be free. */
  phrase?: BillingPhrase;
  groups: ProviderGroupId[];
  /** A memory provider's card: the runtime's declaration of it, which the connect step reads. */
  memory?: MemoryProviderChoice;
  /** How it connects, where the method's own words would mislead: Fold takes a personal access token. */
  connectLabel?: string;
  /** The connect step's line under the name, where it is shorter than `description`. */
  connectDescription?: string;
}

/** One stored account, as `onboard.status` lists it: enough to say which card it came from. */
export interface ConnectedAccount {
  provider: string;
  type?: string;
  /** Held by a router (the row's `via`): stored as the router's key, whatever plan stands behind it. */
  viaRouter?: boolean;
  /** What stands behind a router-held account (`account.profileSource`): "oauth" for a subscription's sign-in. */
  profileSource?: string;
  /** The row's `accountKind`, read only when a router-held account names no `profileSource`. */
  accountKind?: string;
}

/**
 * The credential type a card would have stored for this account. A router-held subscription is stored as the
 * router's key (`type: "api_key"`), but it is a subscription's sign-in, so it belongs on the sign-in card.
 */
function cardTypeOf(account: ConnectedAccount): string | undefined {
  if (!account.viaRouter) return account.type;
  const source = account.profileSource ?? (account.accountKind === "subscription" ? "oauth" : undefined);
  return source === "oauth" ? "oauth" : account.type;
}

export function providerChoices(
  rows: readonly ConnectableProvider[],
  opts?: { includeHidden?: boolean },
): ProviderChoice[] {
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const includeHidden = opts?.includeHidden === true;
  const defs = providerDefs(rows);
  // Google Antigravity is a machine-held vendor-CLI sign-in set up in a chat
  // (`assistant-setup`, plan A-1126-42); `providers.available` intentionally
  // strips machine sign-ins (never API-key/OAuth cards), so surface its
  // assistant-setup card here alongside the custom endpoint when not supplied.
  const assistantSetupDef = defs.some((def) => def.id === "google-antigravity")
    ? undefined
    : fallbackProviderDefById("google-antigravity");
  const cards = (assistantSetupDef ? [...defs, assistantSetupDef] : defs)
    .filter((def) => includeHidden || !def.hiddenFromAdd)
    .map((def): ProviderChoice => {
    const method: ConnectMethod =
      def.auth === "api-key"
        ? def.baseUrlField
          ? "endpoint"
          : "key"
        : def.auth === "assistant-setup"
          ? "assistant"
          : "sign-in";
    const preview = byId.get(catalogueIdOf(def))?.newAccount?.[def.auth === "api-key" ? "key" : "signIn"];
    const serves = preview?.serves ?? [];
    // A self-hosted router (baseUrlField) may be free, plan-covered, or pay-per-use, like a custom endpoint.
    // A card the catalogue has no row for says how it bills itself (Google Antigravity: in the plan).
    // Player One plans come with the plan (A-1201-11, T-1207): "Included" says how they bill, with no second chip.
    const included = isPlayerOnePlanProvider(def.id);
    const phrase = def.baseUrlField || included ? undefined : (preview?.phrase ?? def.phrase);
    return {
      id: def.id,
      name: def.name,
      description: def.description,
      logo: { providerId: def.id, ...(def.logoSrc ? { src: def.logoSrc } : {}), colorClass: def.color },
      method,
      // A card that leads with a sign-in says so, though its key is the fallback (GitHub Copilot).
      ...(def.deviceSignIn ? { connectLabel: CONNECT_METHOD_LABELS["sign-in"] } : {}),
      ...(included ? { connectLabel: INCLUDED_LABEL } : {}),
      serves,
      ...(phrase ? { phrase } : {}),
      ...(def.connectDescription ? { connectDescription: def.connectDescription } : {}),
      groups: groupsServing(serves),
    };
  });
  const custom = byId.get(CUSTOM_CHOICE_ID)?.newAccount?.key?.serves ?? [];
  return [
    ...cards,
    {
      id: CUSTOM_CHOICE_ID,
      name: "Custom provider",
      description: "Any OpenAI-compatible or Ollama endpoint, by its address",
      logo: { providerId: CUSTOM_CHOICE_ID, colorClass: "bg-muted text-muted-foreground" },
      method: "endpoint",
      serves: custom,
      groups: groupsServing(custom),
    },
  ];
}

/**
 * The memory providers' cards (Fold Community, Fold): the Memory group, from
 * the runtime's `memory_accounts.list`. Each says how it connects and how a new
 * account would bill, as the runtime declares it; the group shows once one of
 * them is offered.
 */
export function memoryProviderChoices(providers: readonly MemoryProviderChoice[]): ProviderChoice[] {
  return providers.map((provider) => ({
    id: `memory:${provider.id}`,
    name: provider.name,
    description: provider.description,
    logo: { providerId: provider.id, colorClass: "bg-primary/10 text-primary" },
    method: provider.connect === "token" ? "key" : "endpoint",
    ...(provider.connect === "token" ? { connectLabel: "Personal access token" } : {}),
    serves: [],
    phrase: provider.bills,
    groups: ["memory"],
    memory: provider,
  }));
}

/**
 * How many stored accounts came from each card (`setupIdForProvider`), a router-held subscription on its sign-in
 * card. Reconnecting an account still reads its stored type (`ProvidersSection`), so this changes only the counts.
 */
export function connectedByChoice(
  accounts: readonly ConnectedAccount[],
  availableRows?: readonly ConnectableProvider[],
): Map<string, number> {
  const defs = availableRows ? providerDefs(availableRows) : undefined;
  const counts = new Map<string, number>();
  for (const account of accounts) {
    const type = cardTypeOf(account);
    const id = setupIdForProvider({ provider: account.provider, ...(type ? { type } : {}) }, defs);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/** What a card's way of connecting is called on the card and in the connect step's header. */
export function connectLabelOf(choice: ProviderChoice): string {
  return choice.connectLabel ?? CONNECT_METHOD_LABELS[choice.method];
}

/** What Player One Provider's card says in place of how it connects: it comes with the Player One plan. */
export const INCLUDED_LABEL = "Included";

/** The words for each way of connecting. */
export const CONNECT_METHOD_LABELS: Readonly<Record<ConnectMethod, string>> = {
  "sign-in": "Sign in",
  key: "API key",
  endpoint: "Address and key",
  assistant: "Set up in a chat",
};
