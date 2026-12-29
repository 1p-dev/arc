import type { BillingPhrase } from "@/lib/billingPhrase";
import { GITHUB_SIGN_IN_PROVIDER } from "@/lib/github-device-sign-in";
import { providerDataTermsId } from "@/lib/provider-data-terms";
import type { ProviderPageLinks } from "@/lib/provider-links";
import {
  type ConnectableProvider,
  type ConnectBaseUrlField,
  type ConnectCardAuth,
  type ConnectEndpoint,
  defaultEndpoint,
  type ProviderAccountNotes,
  type ProviderConnectCardMeta,
  providerLogoSrc,
} from "@/lib/providerConnectCards";

/**
 * The providers the Add an account dialog offers and how each connects, driven
 * strictly by `providers.available` (`connectCards[]` + `uiMeta` per
 * `03-step-6-data-driven-ui.md` §2A, with a graceful bridge for pre-Step-1
 * `providers.available` rows while manifests migrate).
 *
 * Visibility rule: a provider absent from `providers.available` NEVER emits a
 * card here, so removing an extension or subscription attachment hides its
 * Add Account & Quick Add entries with zero UI code edits.
 */

export type AuthMethod = "api-key" | "paste-token" | "browser-oauth" | "assistant-setup";

export interface ProviderDef {
  id: string;
  name: string;
  description: string;
  color: string;
  auth: AuthMethod;
  placeholder?: string;
  /** For api-key providers: a caveat shown in the enter-key modal. */
  apiKeyWarning?: string;
  /** A decision model provider: its data-terms box says it is also sent browser pages. */
  judgement?: boolean;
  /** For api-key providers: a "where to get your key" link + guidance. */
  apiKeyHelp?: { url: string; linkText: string; hint?: string };
  /** Canonical provider id for a paste-token connection. */
  tokenProvider?: string;
  tokenHint?: string;
  tokenInstructions?: string[];
  /** For browser-oauth providers: the provider key passed to onboard.oauth.start. */
  oauthProvider?: string;
  /** Human-readable provider label for OAuth / device sign-in screens (from manifest metadata). */
  oauthProviderLabel?: string;
  oauthInstructions?: string[];
  /** Optional confirmation warning before auth flow starts. */
  subscriptionWarning?: string;
  /** Optional red instruction line in that warning. */
  connectHint?: string;
  /** Shorter line under the name on the connect step. */
  connectDescription?: string;
  /** How a new account bills, for cards without a catalogue row (assistant-setup). */
  phrase?: BillingPhrase;
  /** Billing phrase meaning in the card's own words. */
  phraseMeaning?: string;
  /** What the provider has said publicly about using its plan this way (`ConnectAside`). */
  known?: ProviderKnownFacts;
  /** Connect through the centralised providers store (`providers.connect`). */
  connect?: { type: string; providerId?: string; label?: string };
  /** A generic card built from `providers.available`. */
  generic?: true;
  /** Device-code sign-in flow (e.g. GitHub Copilot). */
  deviceSignIn?: true;
  /** Expected verification page URL for device-code sign-in (from manifest metadata). */
  deviceVerifyUrl?: string;
  /** Surface in the empty-state Quick Add strip on Admin > Accounts. */
  quickAdd?: boolean;
  quickAddOrder?: number;
  /** Catalogue account notes. */
  account?: ProviderAccountNotes;
  /** Catalogue links to the provider's own pages. */
  links?: ProviderPageLinks;
  /** Docs or pricing page linked under the key form. */
  docsUrl?: string;
  /** Terms URL from manifest connect card metadata. */
  termsUrl?: string;
  /** Logo file or URL for the card. */
  logoSrc?: string;
  /** Regional endpoints to choose between, and the default. */
  endpoints?: ConnectEndpoint[];
  defaultBaseUrl?: string;
  /** Free-text router/endpoint address input (e.g. CLIProxyAPI). */
  baseUrlField?: ConnectBaseUrlField;
  /** Hide from Add Account chooser while keeping reconnect/edit flows working. */
  hiddenFromAdd?: boolean;
  /** The customer's data terms for this provider are the platform's own, accepted at sign-up, so the third-party data-terms box isn't shown. */
  coveredByPlatformTerms?: boolean;
}

export interface ProviderKnownFacts {
  title: string;
  lines: Array<{ text: string; source?: { label: string; url: string } }>;
}

/**
 * Optional rich copy enrichments keyed by canonical cardId (OAuth step copy,
 * caveats, public facts, and runtime-native TypeSafe copy). NEVER emitted on
 * their own — only applied when `providers.available` actually lists that
 * provider/card, or when opening a direct deep link before the catalogue loads.
 */
type CardCopyEnrichment = Partial<ProviderDef> & {
  id: string;
  providerId: string;
  auth: AuthMethod;
  name: string;
  description: string;
  color: string;
};

const CARD_COPY_ENRICHMENTS: readonly CardCopyEnrichment[] = [
  {
    id: "codex",
    providerId: "openai-codex",
    name: "ChatGPT Subscription",
    description: "ChatGPT Plus/Pro via OpenAI",
    color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]",
    auth: "browser-oauth",
    oauthProvider: "openai-codex",
    oauthProviderLabel: "ChatGPT",
    quickAdd: true,
    quickAddOrder: 20,
    oauthInstructions: [
      "Click the button below to sign in with OpenAI.",
      "After signing in, your browser will redirect to localhost -- this is expected to fail.",
      "Copy the full URL from your browser address bar and paste it below.",
    ],
  },
  {
    id: "claude-code",
    providerId: "anthropic",
    name: "Claude Subscription",
    description: "Anthropic subscription (Claude Pro/Max)",
    color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--tone-warning-fg))]",
    auth: "browser-oauth",
    oauthProvider: "anthropic",
    oauthProviderLabel: "Anthropic",
    quickAdd: true,
    quickAddOrder: 10,
    oauthInstructions: [
      "Click the button below to sign in with your Anthropic account.",
      "After signing in, the page will display an authorization code.",
      "Copy the code and paste it below.",
    ],
  },
  {
    id: "xai",
    providerId: "xai",
    name: "xAI Subscription",
    description: "Grok via X Premium / SuperGrok subscription",
    color: "bg-neutral-500/10 text-neutral-600",
    auth: "browser-oauth",
    oauthProvider: "xai",
    oauthProviderLabel: "xAI",
    quickAdd: true,
    quickAddOrder: 30,
    subscriptionWarning:
      "You need an X Premium or SuperGrok subscription. xAI doesn't publish exact usage limits, so they can vary.",
    connectHint:
      "After allowing access, xAI will show an authorization code. Copy it and paste it below.",
  },
  {
    id: "kimi",
    providerId: "kimi",
    name: "Kimi Code",
    description: "Subscription: uses your Kimi membership allowance",
    color: "bg-teal-500/10 text-teal-600",
    auth: "api-key",
    placeholder: "Kimi Code API key",
    connect: { type: "anthropic_compat", providerId: "kimi" },
    quickAdd: true,
    quickAddOrder: 40,
    apiKeyWarning: "Model availability and usage allowance depend on your Kimi membership tier.",
    apiKeyHelp: {
      url: "https://www.kimi.ai/code/console",
      linkText: "Create a Kimi Code API key",
      hint: "Use a key from the Kimi Code console of the region you choose. Kimi API keys and credit are separate and will not work here.",
    },
  },
  {
    id: "google-antigravity",
    providerId: "google-antigravity",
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
  {
    id: "cloud-ollama",
    providerId: "cloud-ollama",
    name: "Ollama Cloud",
    description: "Cloud-hosted open models (DeepSeek, Qwen, Gemma, Mistral)",
    color: "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]",
    auth: "api-key",
    placeholder: "Ollama API key",
    connect: { type: "cloud-ollama", providerId: "cloud-ollama" },
  },
  {
    id: "openrouter",
    providerId: "openrouter",
    name: "OpenRouter",
    description: "Access many models with one API key",
    color: "bg-brand-icon/[0.12] text-brand-icon",
    auth: "api-key",
    connect: { type: "openai_compat", providerId: "openrouter" },
    placeholder: "sk-or-...",
  },
  {
    id: "anthropic-api",
    providerId: "anthropic",
    name: "Anthropic API key",
    description: "Direct API access, billed per use",
    color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--tone-warning-fg))]",
    auth: "api-key",
    connect: { type: "anthropic", providerId: "anthropic", label: "api-key" },
    placeholder: "sk-ant-...",
  },
  {
    id: "openai-api",
    providerId: "openai",
    name: "OpenAI API key",
    description: "Direct API access, billed per use",
    color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]",
    auth: "api-key",
    connect: { type: "openai", providerId: "openai" },
    placeholder: "sk-...",
  },
  {
    id: "google-api",
    providerId: "google",
    name: "Google Gemini API key",
    description: "Direct API access, billed per use",
    color: "bg-blue-500/10 text-blue-600",
    auth: "api-key",
    connect: { type: "google", providerId: "google" },
    placeholder: "AI...",
  },
  {
    id: "xai-api",
    providerId: "xai",
    name: "xAI (Grok)",
    description: "Direct API access, billed per use",
    color: "bg-neutral-500/10 text-neutral-600",
    auth: "api-key",
    connect: { type: "xai", providerId: "xai", label: "api-key" },
    placeholder: "xai-...",
  },
  {
    id: "zai",
    providerId: "zai",
    name: "Z.AI (GLM)",
    description: "Z.AI's GLM models, from a curated list",
    color: "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]",
    auth: "api-key",
    placeholder: "Z.AI API key",
    connect: { type: "openai_compat", providerId: "zai" },
    apiKeyWarning:
      "Each Z.AI API key can be used on one installation only. Use a separate key for each installation you connect.",
    apiKeyHelp: {
      url: "https://z.ai",
      linkText: "Open your Z.AI API keys",
      hint: "sign in or create an account, then create a key.",
    },
  },
  {
    id: "moonshot",
    providerId: "moonshot",
    name: "Kimi API",
    description: "Pay as you go, billed by the Kimi Open Platform",
    color: "bg-teal-500/10 text-teal-600",
    auth: "api-key",
    placeholder: "Kimi API key",
    connect: { type: "openai_compat", providerId: "moonshot" },
    apiKeyHelp: {
      url: "https://platform.kimi.ai/console/api-keys",
      linkText: "Create a Kimi API key",
      hint: "This uses separate pay-as-you-go credit. Kimi Code keys and membership allowance will not work here.",
    },
  },
  {
    id: "fal",
    providerId: "fal",
    name: "fal (image generation)",
    description: "FLUX image generation, billed per image",
    color: "bg-sky-500/10 text-sky-600",
    auth: "api-key",
    placeholder: "fal API key",
    connect: { type: "openai_compat", providerId: "fal" },
    apiKeyHelp: {
      url: "https://fal.ai/dashboard/keys",
      linkText: "Create a fal API key",
      hint: "create an API-scope key, copy it immediately (it is shown once), then paste it here.",
    },
  },
  {
    id: "typesafe",
    providerId: "typesafe",
    name: "TypeSafe",
    judgement: true,
    description: "Fast typed decisions for flows, watchers and triage",
    color: "bg-emerald-500/10 text-[hsl(var(--tone-success-fg))]",
    auth: "api-key",
    placeholder: "TypeSafe API key",
    connect: { type: "openai_compat", providerId: "typesafe" },
    apiKeyWarning:
      "TypeSafe is a new service: anyone can sign up for a key, and its API may still change. Arc treats it as a beta feature.",
    apiKeyHelp: {
      url: "https://console.typesafe.ai/keys",
      linkText: "Open your TypeSafe API keys",
      hint: "create a key in the TypeSafe console, then paste it here. Arc checks it with TypeSafe before saving. Once connected, your agents gain a decide tool and your flows can ask for a decision by name.",
    },
  },
];

const ENRICHMENT_BY_CARD_ID = new Map<string, CardCopyEnrichment>(
  CARD_COPY_ENRICHMENTS.map((entry) => [entry.id, entry] as const),
);

const ENRICHMENT_ORDER_BY_CARD_ID = new Map<string, number>(
  CARD_COPY_ENRICHMENTS.map((entry, index) => [entry.id, index] as const),
);

const ENRICHMENT_ALIASES: Readonly<Record<string, string>> = {
  "anthropic-oauth": "claude-code",
  "anthropic-api-key": "anthropic-api",
  "openai-codex": "codex",
  "openai-api-key": "openai-api",
  "google-api-key": "google-api",
  "xai-oauth": "xai",
  "xai-api-key": "xai-api",
};

function enrichmentForCardId(cardId: string): CardCopyEnrichment | undefined {
  const direct = ENRICHMENT_BY_CARD_ID.get(cardId);
  if (direct) return direct;
  const alias = ENRICHMENT_ALIASES[cardId];
  return alias ? ENRICHMENT_BY_CARD_ID.get(alias) : undefined;
}

function enrichmentsForProvider(providerId: string): CardCopyEnrichment[] {
  const norm = providerId.trim().toLowerCase();
  return CARD_COPY_ENRICHMENTS.filter((entry) => entry.providerId === norm);
}

/** Map a manifest `connectCards[].auth` value onto the setup screen's `AuthMethod`. */
function mapConnectCardAuth(auth: ConnectCardAuth): AuthMethod {
  if (auth === "oauth") return "browser-oauth";
  if (auth === "assistant_setup") return "assistant-setup";
  if (auth === "token") return "paste-token";
  return "api-key";
}

function resolveLogoSrc(logo: string | undefined): string | undefined {
  if (!logo) return undefined;
  if (logo.startsWith("/") || logo.startsWith("http://") || logo.startsWith("https://")) return logo;
  if (logo.includes(".")) return providerLogoSrc(logo);
  return undefined;
}

/**
 * The data terms id an API key for `provider` is confirmed under: that of the
 * API-key card which connects it. A hand-written card confirms under its own
 * id (`anthropic-api`), a generic card under the provider's, which is its id.
 * Every path that stores a provider's key (its card, Migrate on the Providers
 * page) asks under this one id, so one tick answers for all of them.
 */
export function apiKeyDataTermsId(provider: string, defs?: readonly ProviderDef[]): string {
  const card =
    defs?.find((p) => p.auth === "api-key" && (p.connect?.providerId ?? p.id) === provider) ??
    CARD_COPY_ENRICHMENTS.find(
      (p) => p.auth === "api-key" && (p.connect?.providerId ?? p.id) === provider,
    );
  return providerDataTermsId(card?.id ?? provider, "api_key");
}

/**
 * The data-terms consent key for a card (`provider:method`).
 */
export function dataTermsIdForCard(card: Pick<ProviderDef, "id" | "auth" | "connect" | "oauthProvider" | "tokenProvider">): string {
  const provider = card.connect?.providerId ?? card.oauthProvider ?? card.tokenProvider ?? card.id;
  return providerDataTermsId(provider, card.auth === "api-key" ? "api_key" : "subscription");
}

/**
 * The data-terms consent key for a legacy env-var migration (`provider:api_key`).
 */
export function dataTermsIdForProvider(provider: string): string {
  return providerDataTermsId(provider, "api_key");
}

function defFromConnectCardMeta(
  row: ConnectableProvider,
  meta: ProviderConnectCardMeta,
  hasOAuthSibling: boolean,
): ProviderDef {
  const enrichment = enrichmentForCardId(meta.cardId);
  const auth = mapConnectCardAuth(meta.auth);
  const card = row.card;
  const targetProvider = meta.provider ?? row.id;
  const logoSrc = resolveLogoSrc(row.uiMeta?.logo) ?? (card?.logo ? providerLogoSrc(card.logo) : undefined);
  const isDevice = meta.auth === "device_code";
  const connect =
    auth === "api-key"
      ? enrichment?.connect ?? {
          type: targetProvider,
          providerId: targetProvider,
          ...(hasOAuthSibling ? { label: "api-key" } : {}),
        }
      : undefined;

  return {
    ...(enrichment ? { ...enrichment } : {}),
    id: meta.cardId,
    name: meta.title,
    description: meta.subtitle ?? (row.fromExtension && row.description ? row.description : undefined) ?? card?.description ?? enrichment?.description ?? "",
    color: enrichment?.color ?? "bg-muted text-muted-foreground",
    auth,
    ...(auth === "browser-oauth"
      ? {
          oauthProvider: targetProvider,
          oauthProviderLabel: meta.oauthProviderLabel ?? row.uiMeta?.displayName ?? enrichment?.oauthProviderLabel ?? row.label,
        }
      : {}),
    ...(auth === "api-key"
      ? {
          placeholder: card?.keyPlaceholder ?? enrichment?.placeholder ?? `${meta.title} API key`,
          ...(card?.keyHelp ? { apiKeyHelp: card.keyHelp } : enrichment?.apiKeyHelp ? { apiKeyHelp: enrichment.apiKeyHelp } : {}),
          ...(connect ? { connect } : {}),
        }
      : {}),
    ...(isDevice
      ? {
          deviceSignIn: true as const,
          oauthProviderLabel: meta.oauthProviderLabel ?? row.uiMeta?.displayName ?? row.label,
          ...(meta.deviceVerifyUrl ? { deviceVerifyUrl: meta.deviceVerifyUrl } : {}),
        }
      : {}),
    ...(meta.quickAdd !== undefined ? { quickAdd: meta.quickAdd } : {}),
    ...(meta.quickAddOrder !== undefined ? { quickAddOrder: meta.quickAddOrder } : {}),
    ...(row.account ? { account: row.account } : enrichment?.account ? { account: enrichment.account } : {}),
    ...(row.links ? { links: row.links } : enrichment?.links ? { links: enrichment.links } : {}),
    ...(meta.docsUrl ? { docsUrl: meta.docsUrl } : card?.docsUrl ? { docsUrl: card.docsUrl } : {}),
    ...(meta.termsUrl ? { termsUrl: meta.termsUrl } : {}),
    ...(logoSrc ? { logoSrc } : {}),
    ...(card?.endpoints
      ? { endpoints: card.endpoints, defaultBaseUrl: defaultEndpoint(card.endpoints, row.baseUrl) }
      : {}),
    ...(card?.baseUrlField ? { baseUrlField: card.baseUrlField } : {}),
    ...(meta.hiddenFromAdd || card?.hiddenFromAdd ? { hiddenFromAdd: true } : {}),
    ...(meta.coveredByPlatformTerms ? { coveredByPlatformTerms: true } : {}),
    generic: true,
  };
}

/**
 * Generic connect cards built from `providers.available` rows that carry a
 * `card` block (C3), or manifest `connectCards[]` (Step 6). Exported for tests
 * and callers that inspect generic cards directly.
 */
export function genericProviderDefs(rows: readonly ConnectableProvider[]): ProviderDef[] {
  return rows.flatMap((row): ProviderDef[] => {
    if (row.id === "custom") return [];
    if (row.connectCards && row.connectCards.length > 0) {
      const hasOAuth = row.connectCards.some((c) => c.auth === "oauth");
      return row.connectCards
        .filter((meta) => !(meta.auth === "keyless" && !row.card && !enrichmentForCardId(meta.cardId)))
        .map((meta) => defFromConnectCardMeta(row, meta, hasOAuth));
    }
    const card = row.card;
    if (!card) return [];
    const enrichment = enrichmentForCardId(row.id);
    const isDevice =
      row.authKinds?.includes("device_code") === true ||
      card.auth === "device_code" ||
      row.id === GITHUB_SIGN_IN_PROVIDER;
    const logoSrc = resolveLogoSrc(row.uiMeta?.logo) ?? (card.logo ? providerLogoSrc(card.logo) : undefined);
    return [
      {
        ...(enrichment ? { ...enrichment } : {}),
        id: row.id,
        name: row.label,
        description: row.fromExtension && row.description ? row.description : card.description,
        color: enrichment?.color ?? "bg-muted text-muted-foreground",
        auth: mapConnectCardAuth(card.auth),
        placeholder: card.keyPlaceholder,
        ...(card.keyHelp ? { apiKeyHelp: card.keyHelp } : enrichment?.apiKeyHelp ? { apiKeyHelp: enrichment.apiKeyHelp } : {}),
        connect: enrichment?.connect ?? { type: row.id },
        generic: true,
        ...(isDevice ? { deviceSignIn: true as const } : {}),
        ...(row.account ? { account: row.account } : {}),
        ...(row.links ? { links: row.links } : {}),
        ...(card.docsUrl ? { docsUrl: card.docsUrl } : {}),
        ...(logoSrc ? { logoSrc } : {}),
        ...(card.endpoints
          ? { endpoints: card.endpoints, defaultBaseUrl: defaultEndpoint(card.endpoints, row.baseUrl) }
          : {}),
        ...(card.baseUrlField ? { baseUrlField: card.baseUrlField } : {}),
        ...(card.hiddenFromAdd ? { hiddenFromAdd: true } : {}),
      },
    ];
  });
}

/** The provider id an account of this card is stored under, as the catalogue rows and Accounts page name it. */
export function catalogueIdOf(
  def: Pick<ProviderDef, "id" | "connect" | "oauthProvider" | "tokenProvider">,
): string {
  return (def.connect?.providerId ?? def.oauthProvider ?? def.tokenProvider ?? def.id).toLowerCase();
}

/**
 * True when `def` is one of the cards `row` declares in its own `connectCards[]`:
 * that card's title, subtitle and sign-in label are already the extension's own
 * copy, so the row's provider-level label never replaces them.
 */
export function isRowOwnConnectCard(def: Pick<ProviderDef, "id">, row: ConnectableProvider | undefined): boolean {
  return Boolean(row?.connectCards?.some((meta) => meta.cardId === def.id));
}

/**
 * Overlay an extension-supplied label and description from `providers.available`
 * onto a card definition. Non-extension (stock bundled) rows, and cards the
 * extension declares itself in `connectCards[]`, leave copy untouched.
 */
export function applyProviderRowCopy(def: ProviderDef, row: ConnectableProvider | undefined): ProviderDef {
  if (!row?.fromExtension || isRowOwnConnectCard(def, row)) return def;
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
 * All provider cards for the Add an account chooser and connect dialog, driven
 * strictly by `providers.available` (`rows`):
 * - Rows with `connectCards[]` (Step 6 manifests) emit exactly those cards.
 * - Pre-Step-1 rows without `connectCards[]` emit cards matching their declared
 *   `authKinds` / `card`, enriched with known copy where present.
 * - Any provider absent from `rows` emits ZERO cards.
 */
export function providerDefs(rows: readonly ConnectableProvider[]): ProviderDef[] {
  const out: ProviderDef[] = [];
  const emittedCardIds = new Set<string>();

  for (const row of rows) {
    if (row.id === "custom") continue;

    if (row.connectCards && row.connectCards.length > 0) {
      const hasOAuth = row.connectCards.some((c) => c.auth === "oauth");
      for (const meta of row.connectCards) {
        if (meta.auth === "keyless" && !row.card && !enrichmentForCardId(meta.cardId)) continue;
        if (emittedCardIds.has(meta.cardId)) continue;
        emittedCardIds.add(meta.cardId);
        out.push(applyProviderRowCopy(defFromConnectCardMeta(row, meta, hasOAuth), row));
      }
      continue;
    }

    const enrichments = enrichmentsForProvider(row.id);
    if (enrichments.length > 0) {
      const authKinds = row.authKinds;
      for (const enrichment of enrichments) {
        if (emittedCardIds.has(enrichment.id)) continue;
        // Respect declared authKinds when present: if an extension only declares
        // `api_key` (e.g. Claude/xAI subscription attachment unmounted), never emit
        // its OAuth subscription card.
        if (authKinds && authKinds.length > 0) {
          if (enrichment.auth === "browser-oauth" && !authKinds.includes("oauth") && !authKinds.includes("token")) {
            continue;
          }
          if (
            enrichment.auth === "api-key" &&
            !row.card &&
            !authKinds.includes("api_key") &&
            !authKinds.includes("token") &&
            !authKinds.includes("device_code")
          ) {
            continue;
          }
          if (enrichment.auth === "assistant-setup" && !authKinds.includes("assistant_setup")) {
            continue;
          }
        }
        emittedCardIds.add(enrichment.id);
        const card = row.card;
        const logoSrc = resolveLogoSrc(row.uiMeta?.logo) ?? (card?.logo ? providerLogoSrc(card.logo) : undefined);
        const merged: ProviderDef = {
          ...enrichment,
          ...(row.account ? { account: row.account } : {}),
          ...(row.links ? { links: row.links } : {}),
          ...(card?.docsUrl ? { docsUrl: card.docsUrl } : {}),
          ...(logoSrc ? { logoSrc } : {}),
          ...(card?.endpoints
            ? { endpoints: card.endpoints, defaultBaseUrl: defaultEndpoint(card.endpoints, row.baseUrl) }
            : {}),
          ...(card?.baseUrlField ? { baseUrlField: card.baseUrlField } : {}),
          ...(card?.hiddenFromAdd ? { hiddenFromAdd: true } : {}),
        };
        out.push(applyProviderRowCopy(merged, row));
      }
      continue;
    }

    if (row.card) {
      for (const generic of genericProviderDefs([row])) {
        if (!emittedCardIds.has(generic.id)) {
          emittedCardIds.add(generic.id);
          out.push(generic);
        }
      }
    }
  }

  return out
    .map((def, index) => ({ def, index, order: ENRICHMENT_ORDER_BY_CARD_ID.get(def.id) ?? Number.POSITIVE_INFINITY }))
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map((entry) => entry.def);
}

/**
 * Fallback lookup ONLY for direct-open `ProviderSetupScreen` (`initialProviderId`)
 * when `providers.available` has not returned rows yet (e.g. runtime-native
 * `typesafe` or isolated unit tests). Never used to populate the chooser or
 * Quick Add strip.
 */
export function fallbackProviderDefById(setupId: string): ProviderDef | undefined {
  const enrichment = enrichmentForCardId(setupId);
  return enrichment ? { ...enrichment } : undefined;
}

/** Quick-add chip entry for the Accounts page empty state. */
export interface QuickAddProviderItem {
  setupId: string;
  name: string;
  logo: string;
  logoSrc?: string;
}

/**
 * Derive Quick Add buttons strictly from installed `providers.available` rows
 * (`connectCards` flagged `quickAdd: true`, sorted by `quickAddOrder`).
 * Never surfaces an uninstalled provider.
 */
export function quickAddProvidersFromAvailable(rows: readonly ConnectableProvider[]): QuickAddProviderItem[] {
  const defs = providerDefs(rows).filter((def) => !def.hiddenFromAdd);
  const flagged = defs
    .filter((def) => def.quickAdd === true)
    .sort((a, b) => (a.quickAddOrder ?? 999) - (b.quickAddOrder ?? 999) || a.name.localeCompare(b.name));
  return flagged.map((def) => ({
    setupId: def.id,
    name: def.oauthProviderLabel ?? def.name,
    logo: catalogueIdOf(def),
    ...(def.logoSrc ? { logoSrc: def.logoSrc } : {}),
  }));
}

function normalizeLookupProvider(provider: string): string {
  const norm = provider.trim().toLowerCase();
  if (norm === "gemini") return "google";
  if (norm === "kimi-code" || norm === "kimi-coding") return "kimi";
  return norm;
}

/**
 * Resolve the connect card id that reconnects an existing account, using active
 * `defs` from `providers.available` when supplied and falling back to card
 * enrichments / provider id without a static lookup table.
 */
export function setupIdForProvider(
  info: { provider: string; type?: string },
  defs?: readonly ProviderDef[],
): string {
  const norm = normalizeLookupProvider(info.provider);
  const wantOAuth = info.type === "oauth" || info.type === "token";
  const wantApiKey = info.type === "api_key";

  const matchIn = (candidates: readonly Pick<ProviderDef, "id" | "auth" | "connect" | "oauthProvider">[]) => {
    const matching = candidates.filter((def) => catalogueIdOf(def) === norm);
    if (matching.length === 0) return undefined;
    if (wantApiKey) {
      return matching.find((def) => def.auth === "api-key")?.id ?? matching[0].id;
    }
    if (wantOAuth) {
      return matching.find((def) => def.auth === "browser-oauth")?.id ?? matching[0].id;
    }
    return matching.find((def) => def.auth === "browser-oauth")?.id ?? matching[0].id;
  };

  if (defs && defs.length > 0) {
    const fromActive = matchIn(defs);
    if (fromActive) return fromActive;
  }

  const fromEnrichments = matchIn(CARD_COPY_ENRICHMENTS);
  if (fromEnrichments) return fromEnrichments;

  return info.provider;
}
