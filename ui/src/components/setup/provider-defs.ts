import type { BillingPhrase } from "@/lib/billingPhrase";
import { GITHUB_SIGN_IN_PROVIDER } from "@/lib/github-device-sign-in";
import { GOOGLE_ANTIGRAVITY_PROVIDER } from "@/lib/machineSignIn";
import { providerDataTermsId } from "@/lib/provider-data-terms";
import type { ProviderPageLinks } from "@/lib/provider-links";
import {
  type ConnectableProvider,
  type ConnectBaseUrlField,
  type ConnectEndpoint,
  defaultEndpoint,
  type ProviderAccountNotes,
  providerLogoSrc,
} from "@/lib/providerConnectCards";

/**
 * The providers the Add an account dialog offers and how each connects: the
 * hand-written cards (the subscriptions' sign-ins, the API keys this file
 * names) and the generic cards built from the catalogue's `providers.available`
 * rows. The chooser lists them, the connect step (ProviderSetupScreen) runs
 * the chosen one's flow, and the Accounts page reopens one for an account
 * (`setupIdForProvider`). Nothing here renders.
 */

/**
 * How a card connects. `assistant-setup` has no form of Arc's: the sign-in happens in the provider's own app on one of
 * the person's computers, which the assistant sets up with them in a chat (Google Antigravity, plan A-1126-42).
 */
export type AuthMethod = "api-key" | "paste-token" | "browser-oauth" | "assistant-setup";

export interface ProviderDef {
  id: string;
  name: string;
  description: string;
  color: string;
  auth: AuthMethod;
  placeholder?: string;
  /** For api-key providers: a caveat shown in the enter-key modal, rendered in a
   *  warning box like CostWarning (e.g. a per-key usage limit). */
  apiKeyWarning?: string;
  /** A decision model provider: its data-terms box says it is also sent the browser pages agents work on. */
  judgement?: boolean;
  /** For api-key providers: a "where to get your key" link + guidance shown in
   *  the enter-key modal (where to create an account and find the API key). */
  apiKeyHelp?: { url: string; linkText: string; hint?: string };
  /** Canonical provider id for a future paste-token connection. */
  tokenProvider?: string;
  tokenHint?: string;
  tokenInstructions?: string[];
  /** For browser-oauth providers: the provider key passed to onboard.oauth.start. */
  oauthProvider?: string;
  oauthInstructions?: string[];
  /** If set, a confirmation warning is shown before the auth flow starts
   *  (e.g. to flag subscription pricing surprises). */
  subscriptionWarning?: string;
  /** Optional red instruction line in that warning (a sign-in quirk to expect). */
  connectHint?: string;
  /** The connect step's line under the name, where it is shorter than the card's own description. */
  connectDescription?: string;
  /** How a new account bills, for a card the catalogue has no row for (an assistant-setup card). */
  phrase?: BillingPhrase;
  /** The billing phrase's meaning in the card's own words, where the shared one would read oddly (`BILLING_MEANINGS`). */
  phraseMeaning?: string;
  /** What the provider has said about using its plan this way, shown beside the connect step (`ConnectAside`). */
  known?: ProviderKnownFacts;
  /**
   * Connect through the CENTRALISED providers store (providers.connect) instead
   * of an env var: the key goes to auth-profiles and the connection to the
   * providers store. The runtime fills base URL / api / discovery mode from its
   * KNOWN_PROVIDERS registry, so the UI only passes the id + store `type`. A
   * curated built-in (e.g. zai) connects discovery:false and shows its CURATED
   * model list; see runtime/src/agents/providers/known-providers.ts.
   *
   * `providerId` overrides the canonical provider id sent to providers.connect
   * when the card id is not itself canonical (e.g. card "openai-api" -> "openai").
   * `label` sets a distinct auth-profile account label so connecting an API key
   * never clobbers a same-provider subscription's `:default` OAuth profile.
   */
  connect?: { type: string; providerId?: string; label?: string };
  /** A generic card (C3): built from the provider's `providers.available` row,
   *  not written in this file. See genericProviderDefs. */
  generic?: true;
  /** The provider signs in with GitHub's device flow (GitHub Copilot): its
   *  connect step leads with Sign in with GitHub, and its key is the fallback. */
  deviceSignIn?: true;
  /** The catalogue's account notes. A generic card carries its own; a
   *  hand-written card reads them by the id it connects as. */
  account?: ProviderAccountNotes;
  /** The catalogue's links to the provider's own pages (key, pricing, docs,
   *  terms, data use), carried and read the same way as `account`. */
  links?: ProviderPageLinks;
  /** The provider's docs or pricing page, linked under the key form. */
  docsUrl?: string;
  /** A logo file for a provider the brand map does not know. */
  logoSrc?: string;
  /** Regional endpoints to choose between, and the one chosen first. */
  endpoints?: ConnectEndpoint[];
  defaultBaseUrl?: string;
  /** Free-text router/endpoint address input for providers whose address is user-supplied (e.g. CLIProxyAPI). */
  baseUrlField?: ConnectBaseUrlField;
  /** Hide from the Add an account chooser while keeping reconnect/edit flows working. */
  hiddenFromAdd?: boolean;
}

/** What a provider has said publicly about a way of connecting: a heading and plain lines, each with its source. */
export interface ProviderKnownFacts {
  title: string;
  lines: Array<{ text: string; source?: { label: string; url: string } }>;
}

/** Provider IDs that use subsidised subscription pricing (not per-token API billing). */
export const SUBSCRIPTION_PROVIDER_IDS = new Set(["claude-code", "codex", "kimi"]);

export const PROVIDERS_SUBSCRIPTION: ProviderDef[] = [
  {
    id: "codex",
    name: "ChatGPT Subscription",
    description: "ChatGPT Plus/Pro via OpenAI",
    color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]",
    auth: "browser-oauth",
    oauthProvider: "openai-codex",
    oauthInstructions: [
      "Click the button below to sign in with OpenAI.",
      "After signing in, your browser will redirect to localhost -- this is expected to fail.",
      "Copy the full URL from your browser address bar and paste it below.",
    ],
  },
  {
    id: "claude-code",
    name: "Claude Subscription",
    description: "Anthropic subscription (Claude Pro/Max)",
    color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]",
    auth: "browser-oauth",
    oauthProvider: "anthropic",
    oauthInstructions: [
      "Click the button below to sign in with your Anthropic account.",
      "After signing in, the page will display an authorization code.",
      "Copy the code and paste it below.",
    ],
  },
  {
    id: "xai",
    name: "xAI Subscription",
    description: "Grok via X Premium / SuperGrok subscription",
    color: "bg-neutral-500/10 text-neutral-600",
    auth: "browser-oauth",
    oauthProvider: "xai",
    // Short pre-connect note: a subscription with fuzzy limits, plus the
    // manual authorization-code handoff shown by xAI after sign-in.
    subscriptionWarning:
      "You need an X Premium or SuperGrok subscription. xAI doesn't publish exact usage limits, so they can vary.",
    connectHint:
      "After allowing access, xAI will show an authorization code. Copy it and paste it below.",
  },
  {
    // Kimi Code is Moonshot AI's coding-membership product. Its key comes from
    // the Kimi Code console and spends membership allowance, not Kimi Open
    // Platform credit. The two Kimi products' credentials are not interchangeable.
    // It runs two services, Overseas (the default) and China, each with its
    // own console: the card offers both from the registry entry's `endpoints`,
    // and the key link follows the region chosen.
    id: "kimi",
    name: "Kimi Code",
    description: "Subscription: uses your Kimi membership allowance",
    color: "bg-teal-500/10 text-teal-600",
    auth: "api-key",
    placeholder: "Kimi Code API key",
    connect: { type: "anthropic_compat" },
    apiKeyWarning:
      "Model availability and usage allowance depend on your Kimi membership tier.",
    apiKeyHelp: {
      url: "https://www.kimi.ai/code/console",
      linkText: "Create a Kimi Code API key",
      hint: "Use a key from the Kimi Code console of the region you choose. Kimi API keys and credit are separate and will not work here.",
    },
  },
  {
    // The subscription works through Google's own Antigravity app, so Arc never signs in: the assistant installs the
    // app on one of the person's computers and they approve Google's sign-in there (plan A-1126-42). The account it
    // leaves is a sign-in held on that computer (`lib/machineSignIn.ts`), stored under this provider id.
    id: GOOGLE_ANTIGRAVITY_PROVIDER,
    name: "Google Antigravity",
    description:
      "Google AI Pro or Ultra, or free use. Set up in a chat with your assistant: Google's own app does the sign-in.",
    connectDescription: "Google AI Pro or Ultra, or free use",
    color: "bg-blue-500/10 text-blue-600",
    auth: "assistant-setup",
    phrase: "in_your_plan",
    phraseMeaning: "Your Google subscription covers it.",
    account: {
      billingNote: "Uses your Google plan's limits (or the free allowance), shared with Antigravity on your other devices.",
    },
    // What Google has said, in plain words (Frank, 27 Nov 2026: "we explain to users what is known").
    known: {
      title: "What Google says",
      lines: [
        {
          text: "Using Google's official Antigravity app with your own sign-in, for your own interactive work, is permitted.",
          source: {
            label: "Google's answer",
            url: "https://discuss.ai.google.dev/t/conflicting-guidance-on-using-t3-code-with-personal-google-ai-subscriptions/197131/3",
          },
        },
        { text: "In apps like Arc, your plan gives you its Gemini models. Claude models stay in Google's own apps." },
        { text: "No switching between accounts and no reusing a sign-in elsewhere. Arc does neither." },
        { text: "Any enforcement by Google applies to Antigravity and Gemini CLI access, not your whole Google account." },
      ],
    },
    links: { pricing: "https://one.google.com/about/plans", docs: "https://antigravity.google/docs" },
  },
];

export const PROVIDERS_OTHER: ProviderDef[] = [
  {
    id: "cloud-ollama",
    name: "Ollama Cloud",
    description: "Cloud-hosted open models (DeepSeek, Qwen, Gemma, Mistral)",
    color: "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]",
    auth: "api-key",
    placeholder: "Ollama API key",
    connect: { type: "cloud-ollama" },
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    description: "Access many models with one API key",
    color: "bg-brand-icon/12 text-brand-icon",
    auth: "api-key",
    connect: { type: "openai_compat" },
    placeholder: "sk-or-...",
  },
];

export const PROVIDERS: ProviderDef[] = [...PROVIDERS_SUBSCRIPTION, ...PROVIDERS_OTHER];

export const API_KEY_PROVIDERS: ProviderDef[] = [
  {
    id: "anthropic-api",
    name: "Anthropic API key",
    description: "Direct API access, billed per use",
    color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]",
    auth: "api-key",
    connect: { type: "anthropic", providerId: "anthropic", label: "api-key" },
    placeholder: "sk-ant-...",
  },
  {
    id: "openai-api",
    name: "OpenAI API key",
    description: "Direct API access, billed per use",
    color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]",
    auth: "api-key",
    connect: { type: "openai", providerId: "openai" },
    placeholder: "sk-...",
  },
  {
    id: "google-api",
    name: "Google Gemini API key",
    description: "Direct API access, billed per use",
    color: "bg-blue-500/10 text-blue-600",
    auth: "api-key",
    connect: { type: "google", providerId: "google" },
    placeholder: "AI...",
  },
  {
    id: "xai-api",
    name: "xAI (Grok)",
    description: "Direct API access, billed per use",
    color: "bg-neutral-500/10 text-neutral-600",
    auth: "api-key",
    connect: { type: "xai", providerId: "xai", label: "api-key" },
    placeholder: "xai-...",
  },
  {
    // Built-in Z.AI provider. Connects through the centralised providers store
    // (providers.connect), so the runtime registers the CURATED GLM catalogue
    // rather than the operator hand-typing a base URL. To get the FULL live
    // model list instead, add z.ai as a custom "Other" OpenAI-compatible
    // provider (that path discovers all of /models).
    id: "zai",
    name: "Z.AI (GLM)",
    description: "Z.AI's GLM models, from a curated list",
    color: "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]",
    auth: "api-key",
    placeholder: "Z.AI API key",
    connect: { type: "openai_compat" },
    apiKeyWarning:
      "Each Z.AI API key can be used on one installation only. Use a separate key for each installation you connect.",
    apiKeyHelp: {
      // The catalogue's `links.keys` (the API keys page) replaces this URL.
      url: "https://z.ai",
      linkText: "Open your Z.AI API keys",
      hint: "sign in or create an account, then create a key.",
    },
  },
  {
    // Kimi API is Moonshot AI's separate pay-as-you-go Open Platform product.
    // Keep the internal `moonshot` id for compatibility, but use the product
    // name in operator-facing copy.
    id: "moonshot",
    name: "Kimi API",
    description: "Pay as you go, billed by the Kimi Open Platform",
    color: "bg-teal-500/10 text-teal-600",
    auth: "api-key",
    placeholder: "Kimi API key",
    connect: { type: "openai_compat" },
    apiKeyHelp: {
      url: "https://platform.kimi.ai/console/api-keys",
      linkText: "Create a Kimi API key",
      hint: "This uses separate pay-as-you-go credit. Kimi Code keys and membership allowance will not work here.",
    },
  },
  {
    // Built-in fal provider -- IMAGE GENERATION only (FLUX). Connects through the
    // centralised providers store (providers.connect) so the key lands in
    // auth-profiles; that is what lights fal up in the Admin → Image Models
    // selector (hasAuthForProvider("fal")). fal has no chat models, so it never
    // appears in the chat model picker. Base URL / api / discovery come from
    // KNOWN_PROVIDERS.fal (curated => discovery:false, no /models scan).
    id: "fal",
    name: "fal (image generation)",
    description: "FLUX image generation, billed per image",
    color: "bg-sky-500/10 text-sky-600",
    auth: "api-key",
    placeholder: "fal API key",
    connect: { type: "openai_compat" },
    apiKeyHelp: {
      url: "https://fal.ai/dashboard/keys",
      linkText: "Create a fal API key",
      hint: "create an API-scope key, copy it immediately (it is shown once), then paste it here.",
    },
  },
  {
    // TypeSafe -- DECISION models only (Jev): typed questions in, probabilities
    // out, no text generated. Like fal it has no chat models, so it never
    // appears in the chat model picker; its row sits under the Decision
    // capability. Base URL / api / discovery come from KNOWN_PROVIDERS.typesafe.
    // The runtime proves the key with TypeSafe (a free GET) before it links it,
    // so a wrong key is refused in this modal rather than sitting "configured"
    // until the first judge call fails.
    id: "typesafe",
    name: "TypeSafe",
    judgement: true,
    description: "Fast typed decisions for flows, watchers and triage",
    color: "bg-emerald-500/10 text-emerald-600",
    auth: "api-key",
    placeholder: "TypeSafe API key",
    connect: { type: "openai_compat" },
    apiKeyWarning:
      "TypeSafe is a new service: anyone can sign up for a key, and its API may still change. Player One treats it as a beta feature.",
    apiKeyHelp: {
      url: "https://console.typesafe.ai/keys",
      linkText: "Open your TypeSafe API keys",
      hint: "create a key in the TypeSafe console, then paste it here. Player One checks it with TypeSafe before saving. Once connected, your agents gain a decide tool and your flows can ask for a decision by name.",
    },
  },
];

export const ALL_PROVIDER_DEFS = [...PROVIDERS, ...API_KEY_PROVIDERS];

/**
 * The data terms id an API key for `provider` is confirmed under: that of the
 * API-key card which connects it. A hand-written card confirms under its own
 * id (`anthropic-api`), a generic card under the provider's, which is its id.
 * Every path that stores a provider's key (its card, Migrate on the Providers
 * page) asks under this one id, so one tick answers for all of them.
 */
export function apiKeyDataTermsId(provider: string): string {
  const card = ALL_PROVIDER_DEFS.find(
    (p) => p.auth === "api-key" && (p.connect?.providerId ?? p.id) === provider,
  );
  return providerDataTermsId(card?.id ?? provider, "api_key");
}

/** Every id a hand-written card connects or signs in as. A generic card never
 *  doubles one; the registry never gives such a provider a card anyway. */
const HAND_WRITTEN_PROVIDER_IDS = new Set(
  ALL_PROVIDER_DEFS.flatMap((p) => [p.id, p.connect?.providerId, p.oauthProvider, p.tokenProvider]).filter(
    (id): id is string => Boolean(id),
  ),
);

/**
 * The generic cards: one per connectable provider whose KNOWN_PROVIDERS entry
 * declares a card, in the gateway's order. Each connects with an API key
 * through the same path as the hand-written API-key cards.
 */
export function genericProviderDefs(rows: readonly ConnectableProvider[]): ProviderDef[] {
  return rows.flatMap((row): ProviderDef[] => {
    const card = row.card;
    if (!card || HAND_WRITTEN_PROVIDER_IDS.has(row.id)) return [];
    return [
      {
        id: row.id,
        name: row.label,
        description: row.fromExtension && row.description ? row.description : card.description,
        color: "bg-muted text-muted-foreground",
        auth: "api-key",
        placeholder: card.keyPlaceholder,
        ...(card.keyHelp ? { apiKeyHelp: card.keyHelp } : {}),
        // The providers store's `type` is a free-form tag the runtime fills in
        // nothing from; like the agent's providers tool, tag it with the id.
        connect: { type: row.id },
        generic: true,
        ...(row.id === GITHUB_SIGN_IN_PROVIDER ? { deviceSignIn: true as const } : {}),
        ...(row.account ? { account: row.account } : {}),
        ...(row.links ? { links: row.links } : {}),
        ...(card.docsUrl ? { docsUrl: card.docsUrl } : {}),
        ...(card.logo ? { logoSrc: providerLogoSrc(card.logo) } : {}),
        ...(card.endpoints
          ? { endpoints: card.endpoints, defaultBaseUrl: defaultEndpoint(card.endpoints, row.baseUrl) }
          : {}),
        ...(card.baseUrlField ? { baseUrlField: card.baseUrlField } : {}),
        ...(card.hiddenFromAdd ? { hiddenFromAdd: true } : {}),
      },
    ];
  });
}

/** The provider id an account of this card is stored under, as the catalogue rows and the Accounts page name it. */
export function catalogueIdOf(def: Pick<ProviderDef, "id" | "connect" | "oauthProvider">): string {
  return (def.connect?.providerId ?? def.oauthProvider ?? def.id).toLowerCase();
}

/**
 * Overlay an extension-supplied label and description from `providers.available`
 * onto a card definition. Non-extension (stock bundled) rows leave hand-written
 * copy untouched so stock installs look identical.
 */
export function applyProviderRowCopy(def: ProviderDef, row: ConnectableProvider | undefined): ProviderDef {
  if (!row?.fromExtension) return def;
  const name = row.extensionLabel ?? def.name;
  const extensionDescription = row.description ?? row.card?.description;
  const description = extensionDescription ?? def.description;
  if (name === def.name && description === def.description && !extensionDescription) return def;
  const next: ProviderDef = {
    ...def,
    name,
    description,
  };
  if (extensionDescription) delete next.connectDescription;
  return next;
}

/**
 * All provider cards for the Add an account chooser and connect dialog: the
 * hand-written cards (with extension-supplied labels and descriptions applied
 * when present) followed by the catalogue's generic cards.
 */
export function providerDefs(rows: readonly ConnectableProvider[]): ProviderDef[] {
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  return [
    ...ALL_PROVIDER_DEFS.map((def) => applyProviderRowCopy(def, byId.get(catalogueIdOf(def)))),
    ...genericProviderDefs(rows),
  ];
}

/** Map from an account's provider to the card that reconnects it. */
const PROVIDER_TO_SETUP_ID: Record<string, string> = {
  anthropic: "claude-code",
  "openai-codex": "codex",
  openrouter: "openrouter",
  openai: "openai-api",
  gemini: "google-api",
  google: "google-api",
  xai: "xai-api",
  fal: "fal",
  typesafe: "typesafe",
  kimi: "kimi",
  "kimi-code": "kimi",
  "kimi-coding": "kimi",
  moonshot: "moonshot",
};

/**
 * The card to reopen for an account. The `xai` provider key is shared by the
 * sign-in card ("xai") and the API-key card ("xai-api"), so it is chosen by
 * credential type: otherwise a SuperGrok sign-in would reconnect through the
 * API-key flow. Anthropic's is the same: a Claude sign-in reopens the sign-in,
 * an Anthropic key the key's card (it reopened the sign-in, and the chooser
 * called the sign-in connected for a key). A generic catalogue card's id IS its provider's id, and so is Z.AI's
 * hand-written one, so a provider the table does not name reopens under its own
 * id; the dialog falls back to the chooser when no card has it.
 */
export function setupIdForProvider(info: { provider: string; type?: string }): string {
  if (info.provider === "xai") return info.type === "api_key" ? "xai-api" : "xai";
  if (info.provider === "anthropic" && info.type === "api_key") return "anthropic-api";
  return PROVIDER_TO_SETUP_ID[info.provider] ?? info.provider;
}
