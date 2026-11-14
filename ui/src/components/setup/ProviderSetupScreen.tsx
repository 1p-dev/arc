import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Sparkles,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import { ProviderAccountNotesBox } from "@/components/ProviderAccountNotes";
import { ProviderLogo } from "@/components/ProviderLogo";
import { ProviderOffersLine } from "@/components/ProviderOffersLine";
import { GateScreen } from "@/components/setup/GateScreen";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { ResponseFrame } from "@/gateway/types";
import { createVaultApi, type VaultItemKind, type VaultRef } from "@/gateway/vaultApi";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { ProviderDataTermsConsent } from "@/components/setup/ProviderDataTermsConsent";
import { dataTermsLinks, type ProviderPageLinks } from "@/lib/provider-links";
import type { ProviderOfferKind } from "@/lib/provider-kinds";
import {
  connectionKindForAuthMethod,
  customEndpointProviderId,
  isProviderDataTermsConfirmed,
  providerDataTermsCopy,
  providerDataTermsId,
  setProviderDataTermsConfirmed,
} from "@/lib/provider-data-terms";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
import { isConfirmedSignIn, signInNoAnswerMessage } from "@/lib/signInErrors";
import { Switch } from "@/components/ui/switch";
import {
  type ConnectableProvider,
  type ConnectEndpoint,
  defaultEndpoint,
  parseConnectableProviders,
  type ProviderAccountNotes,
  providerLogoSrc,
} from "@/lib/providerConnectCards";
import { Notice, NoticeText } from "@/components/ui/notice";

// ---------------------------------------------------------------------------
// Provider definitions
// ---------------------------------------------------------------------------

type AuthMethod = "api-key" | "paste-token" | "browser-oauth" | "cli-only";

interface ProviderDef {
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
  /** For cli-only providers: CLI commands the user must run on the runtime host. */
  cliCommands?: string[];
  cliHint?: string;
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
}

/** Provider IDs that use subsidised subscription pricing (not per-token API billing). */
const SUBSCRIPTION_PROVIDER_IDS = new Set(["claude-code", "codex", "kimi"]);

const REDIRECT_WARNING_WORDS = ["When", "it", "FAILS,", "copy", "the", "URL"];

const PROVIDERS_SUBSCRIPTION: ProviderDef[] = [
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
    description: "Subscription — uses your Kimi membership allowance",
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
];

const PROVIDERS_OTHER: ProviderDef[] = [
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

const PROVIDERS: ProviderDef[] = [...PROVIDERS_SUBSCRIPTION, ...PROVIDERS_OTHER];

const API_KEY_PROVIDERS: ProviderDef[] = [
  {
    id: "anthropic-api",
    name: "Anthropic API key",
    description: "Direct API access (usage-based billing)",
    color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]",
    auth: "api-key",
    connect: { type: "anthropic", providerId: "anthropic", label: "api-key" },
    placeholder: "sk-ant-...",
  },
  {
    id: "openai-api",
    name: "OpenAI API key",
    description: "Direct API access (usage-based billing)",
    color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]",
    auth: "api-key",
    connect: { type: "openai", providerId: "openai" },
    placeholder: "sk-...",
  },
  {
    id: "google-api",
    name: "Google Gemini API key",
    description: "Direct API access (usage-based billing)",
    color: "bg-blue-500/10 text-blue-600",
    auth: "api-key",
    connect: { type: "google", providerId: "google" },
    placeholder: "AI...",
  },
  {
    id: "xai-api",
    name: "xAI (Grok)",
    description: "Direct API access (usage-based billing)",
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
    description: "Built-in Z.AI -- curated GLM models",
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
    description: "Pay as you go — billed by the Kimi Open Platform",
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
    // auth-profiles; that is what lights fal up in the Settings -> Images
    // selector (hasAuthForProvider("fal")). fal has no chat models, so it never
    // appears in the chat model picker. Base URL / api / discovery come from
    // KNOWN_PROVIDERS.fal (curated => discovery:false, no /models scan).
    id: "fal",
    name: "fal (image generation)",
    description: "Built-in fal -- FLUX image generation (per-image billing)",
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
    name: "TypeSafe (decision models)",
    judgement: true,
    description: "Built-in TypeSafe -- fast typed decisions for flows, watchers and triage",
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

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface Props {
  recheck: () => void;
  /** When true, renders without full-screen wrapper and title. */
  embedded?: boolean;
  /** Called on successful auth in embedded mode, with the account the runtime wrote when it named one. */
  onSuccess?: (connected?: ProviderConnected) => void;
  /** Reports the selected provider's display name (or null on the select list)
   *  so an embedding modal can title itself "Add <provider>" -- the embedded
   *  layout renders no title of its own. */
  onSelectedNameChange?: (name: string | null) => void;
  /** Auto-select a provider on mount by its ProviderDef id (e.g. "claude-code", "codex", "openrouter"). */
  initialProviderId?: string;
  /** Reconnect intent (#485): the profile row the operator initiated from. */
  initialProfileId?: string;
  /** Why the operator is being asked to sign in, shown above the sign-in
   *  (the refresh that fell back to it says what the provider answered). */
  notice?: string;
  /** Reports while a sign-in's finishing call is in flight, so an embedding
   *  dialog can refuse to close on a stray click or Escape and lose the
   *  answer. The wait is bounded by the gateway client's own timeout. */
  onBusyChange?: (busy: boolean) => void;
}

/**
 * The account a connect or a sign-in wrote, as the runtime named it, so the
 * embedding dialog can end with what it will be used for (routing experience,
 * section 05). `signIn` is a subscription's sign-in or token, not a key.
 */
export interface ProviderConnected {
  profileId: string;
  signIn: boolean;
}

/** The account a connect's answer names, or nothing. */
function connectedAccount(payload: unknown, signIn: boolean): ProviderConnected | undefined {
  const profileId = (payload as { profileId?: unknown } | undefined)?.profileId;
  return typeof profileId === "string" && profileId.length > 0 ? { profileId, signIn } : undefined;
}

type Phase =
  | "select"
  | "enter-key"
  | "enter-token"
  | "oauth-flow"
  | "cli-instructions"
  | "more-providers"
  | "custom-provider"
  | "saving"
  | "restarting"
  | "error";

const ALL_PROVIDER_DEFS = [...PROVIDERS, ...API_KEY_PROVIDERS];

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
function genericProviderDefs(rows: readonly ConnectableProvider[]): ProviderDef[] {
  return rows.flatMap((row): ProviderDef[] => {
    const card = row.card;
    if (!card || HAND_WRITTEN_PROVIDER_IDS.has(row.id)) return [];
    return [
      {
        id: row.id,
        name: row.label,
        description: card.description,
        color: "bg-muted text-muted-foreground",
        auth: "api-key",
        placeholder: card.keyPlaceholder,
        apiKeyHelp: card.keyHelp,
        // The providers store's `type` is a free-form tag the runtime fills in
        // nothing from; like the agent's providers tool, tag it with the id.
        connect: { type: row.id },
        generic: true,
        ...(row.account ? { account: row.account } : {}),
        ...(row.links ? { links: row.links } : {}),
        ...(card.docsUrl ? { docsUrl: card.docsUrl } : {}),
        ...(card.logo ? { logoSrc: providerLogoSrc(card.logo) } : {}),
        ...(card.endpoints
          ? { endpoints: card.endpoints, defaultBaseUrl: defaultEndpoint(card.endpoints, row.baseUrl) }
          : {}),
      },
    ];
  });
}

// Strip trailing slashes and a trailing API-version segment so URL composition
// stays correct whether the operator pastes the base with or without it.
// OpenAI-compatible: tolerates a trailing `/v1`. Ollama: tolerates a trailing `/api`.
function stripApiSuffix(input: string, isOllama: boolean): string {
  const trimmed = input.replace(/\/+$/, "");
  if (isOllama) return trimmed.replace(/\/api$/i, "");
  return trimmed.replace(/\/v1$/i, "");
}

// Normalise an OpenAI-compatible base URL: append the conventional `/v1` ONLY for
// a bare host. A base that already carries a path (e.g. z.ai's /api/paas/v4, or an
// explicit .../v1) is used as-is, so we never double up to .../v4/v1 (which 404s
// on /models and /chat/completions). Mirrors openaiBaseUrl in plugin/src/tools/providers.ts.
function openaiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    if (!u.pathname || u.pathname === "/") return `${trimmed}/v1`;
    return trimmed;
  } catch {
    return trimmed;
  }
}

// Slugify a provider display name into a stable id (shared by the discover probe
// and the save path so both reference the same provider record).
function providerIdFromName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

// Result shape of the providers.discover RPC (mirrors the runtime's DiscoverResult).
type DiscoverResult = {
  reachable: boolean;
  status?: number;
  authRequired?: boolean;
  models: string[];
  error?: string;
};

export function ProviderSetupScreen({ recheck, embedded, onSuccess, onSelectedNameChange, initialProviderId, initialProfileId, notice, onBusyChange }: Props) {
  const gw = useGateway();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard();
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const vault = useMemo(
    () => projectId ? createVaultApi(gw, { projectId }) : null,
    [gw, projectId],
  );

  const [phase, setPhase] = useState<Phase>("select");
  const [selected, setSelected] = useState<ProviderDef | null>(null);

  // The sign-in's finishing call is in flight. Only that call: it is the one
  // whose answer must not be lost, and the gateway client bounds it.
  const [finishing, setFinishing] = useState(false);
  useEffect(() => {
    onBusyChange?.(finishing);
  }, [finishing, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  // The connectable list (providers.available): the generic cards, and the
  // catalogue's account notes for every provider. Read once per mount (the
  // screen mounts afresh each time the add dialog opens), so a client object
  // that changes identity between renders cannot re-read it in a loop. A
  // failed read shows the hand-written cards alone.
  const [connectable, setConnectable] = useState<ConnectableProvider[]>([]);
  const gwRef = useRef(gw);
  gwRef.current = gw;
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await gwRef.current.request("providers.available", {});
        if (!cancelled && res?.ok) setConnectable(parseConnectableProviders(res.payload));
      } catch {
        // Keep the hand-written cards.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const genericDefs = useMemo(() => genericProviderDefs(connectable), [connectable]);
  const accountNotesById = useMemo(
    () => new Map(connectable.flatMap((row) => (row.account ? [[row.id, row.account] as const] : []))),
    [connectable],
  );
  const selectedAccount = selected
    ? (selected.account ?? accountNotesById.get((selected.connect?.providerId ?? selected.id).toLowerCase()))
    : undefined;
  // The provider's own pages, by the catalogue id the card connects as (a
  // sign-in card names it as its OAuth provider).
  const linksById = useMemo(
    () => new Map(connectable.flatMap((row) => (row.links ? [[row.id, row.links] as const] : []))),
    [connectable],
  );
  const selectedLinks = selected
    ? (selected.links ??
      linksById.get((selected.connect?.providerId ?? selected.oauthProvider ?? selected.id).toLowerCase()))
    : undefined;
  // What each card's provider offers, by the catalogue id it connects as. A
  // subscription sign-in serves chat on its plan, so its card lists none: the
  // line is for a key, which brings every kind.
  const kindsById = useMemo(
    () => new Map(connectable.flatMap((row) => (row.kinds ? [[row.id, row.kinds] as const] : []))),
    [connectable],
  );
  const offersFor = (p: ProviderDef): readonly ProviderOfferKind[] | undefined =>
    p.auth === "api-key"
      ? kindsById.get((p.connect?.providerId ?? p.oauthProvider ?? p.id).toLowerCase())
      : undefined;
  // Surface the current selection's name to an embedding modal for its title.
  useEffect(() => {
    onSelectedNameChange?.(selected?.name ?? null);
  }, [selected, onSelectedNameChange]);
  const [apiKey, setApiKey] = useState("");
  // The generic card's two questions: which regional endpoint, and whether
  // the account is on a plan (asked only where the catalogue offers it).
  const [endpointBaseUrl, setEndpointBaseUrl] = useState("");
  // The operator's answer to "this account is on a plan"; undefined until they
  // touch the switch, which then starts where the catalogue says (on, for a
  // provider whose accounts are on a plan unless declined).
  const [onPlanAnswer, setOnPlan] = useState<boolean | undefined>(undefined);
  // The regions a card offers: a generic card's own, or, for a hand-written
  // card, those its provider's registry entry declares (Kimi Code's Overseas
  // and China services), found by the id it connects as.
  const endpointsById = useMemo(
    () =>
      new Map(
        connectable.flatMap((row) =>
          row.card?.endpoints
            ? [[row.id, { endpoints: row.card.endpoints, defaultBaseUrl: defaultEndpoint(row.card.endpoints, row.baseUrl) }] as const]
            : [],
        ),
      ),
    [connectable],
  );
  const selectedRegions = useMemo(
    () =>
      selected
        ? selected.endpoints
          ? { endpoints: selected.endpoints, defaultBaseUrl: selected.defaultBaseUrl ?? "" }
          : endpointsById.get((selected.connect?.providerId ?? selected.id).toLowerCase())
        : undefined,
    [selected, endpointsById],
  );
  const selectedEndpoints = selectedRegions?.endpoints;
  // A hand-written card's regions can arrive after it was chosen (its row is
  // read once per mount): start it on its provider's own endpoint then.
  useEffect(() => {
    if (selectedRegions && !endpointBaseUrl) setEndpointBaseUrl(selectedRegions.defaultBaseUrl);
  }, [selectedRegions, endpointBaseUrl]);
  // The key page: the chosen region's console where the regions have their
  // own, else the catalogue's key page, else the card's own.
  const chosenEndpoint = selectedEndpoints?.find((endpoint) => endpoint.baseUrl === endpointBaseUrl);
  const selectedKeyHelp = selected?.apiKeyHelp
    ? { ...selected.apiKeyHelp, url: chosenEndpoint?.keysUrl ?? selectedLinks?.keys ?? selected.apiKeyHelp.url }
    : undefined;
  const onPlan = onPlanAnswer ?? selectedAccount?.planUnlessDeclined === true;
  const planSwitchId = useId();
  const [tokenValue, setTokenValue] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [oauthAuthUrl, setOauthAuthUrl] = useState<string | null>(null);
  const [oauthSessionId, setOauthSessionId] = useState<string | null>(null);
  const [oauthFlowType, setOauthFlowType] = useState<"redirect" | "code">("redirect");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [showRedirectWarning, setShowRedirectWarning] = useState(false);
  const [redirectWarningPhase, setRedirectWarningPhase] = useState<"words" | "buttons" | "explain" | null>(null);
  const [visibleWords, setVisibleWords] = useState(0);
  const redirectWarningTriggerRef = useRef<HTMLButtonElement>(null);

  const closeRedirectWarning = useCallback(() => {
    setShowRedirectWarning(false);
    setRedirectWarningPhase(null);
    setVisibleWords(0);
  }, []);

  useEffect(() => {
    if (!showRedirectWarning || redirectWarningPhase !== "words") return;

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setVisibleWords(REDIRECT_WARNING_WORDS.length);
      setRedirectWarningPhase("buttons");
      return;
    }

    const timers = REDIRECT_WARNING_WORDS.map((_, index) => (
      window.setTimeout(() => setVisibleWords(index + 1), (index + 1) * 200)
    ));
    timers.push(window.setTimeout(
      () => setRedirectWarningPhase("buttons"),
      REDIRECT_WARNING_WORDS.length * 200 + 1000,
    ));

    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [redirectWarningPhase, showRedirectWarning]);

  // Custom provider fields
  const [cpName, setCpName] = useState("");
  const [cpBaseUrl, setCpBaseUrl] = useState("");
  const [cpApiKey, setCpApiKey] = useState("");
  const [cpCredentialRef, setCpCredentialRef] = useState<VaultRef | null>(null);
  const [cpCredentialProjectId, setCpCredentialProjectId] = useState<string | null>(null);
  const [cpModelId, setCpModelId] = useState("");
  const [cpApiType, setCpApiType] = useState<"openai" | "ollama">("openai");
  const [cpTestStatus, setCpTestStatus] = useState<"idle" | "testing" | "ok" | "fail">("idle");
  const [cpTestMessage, setCpTestMessage] = useState("");
  const [cpTestRaw, setCpTestRaw] = useState<string | null>(null);
  const [cpTestShowRaw, setCpTestShowRaw] = useState(false);
  // Model ids discovered from the endpoint, surfaced for the operator to confirm
  // before saving (the "discover, then confirm" step). Display-only.
  const [cpDiscovered, setCpDiscovered] = useState<string[] | null>(null);

  // The provider's own data terms (lib/provider-data-terms.ts). Every connect
  // action below waits for this tick; it is remembered in this browser per
  // provider AND per kind of connection, so an API account and a subscription
  // with the same company are each confirmed once. A custom endpoint's
  // "provider" is the host it points at, so editing the URL asks again.
  const dataTermsKind = phase === "custom-provider" ? "custom_endpoint" : selected ? connectionKindForAuthMethod(selected.auth) : null;
  const dataTermsId = useMemo(() => {
    if (phase === "custom-provider") {
      const host = customEndpointProviderId(cpBaseUrl);
      return host ? providerDataTermsId(host, "custom_endpoint") : null;
    }
    return selected ? providerDataTermsId(selected.id, connectionKindForAuthMethod(selected.auth)) : null;
  }, [cpBaseUrl, phase, selected]);
  const [dataTermsConfirmed, setDataTermsConfirmed] = useState(false);
  useEffect(() => {
    setDataTermsConfirmed(isProviderDataTermsConfirmed(dataTermsId));
  }, [dataTermsId]);
  const handleDataTermsChange = useCallback(
    (checked: boolean) => {
      setDataTermsConfirmed(checked);
      setProviderDataTermsConfirmed(dataTermsId, checked);
    },
    [dataTermsId],
  );

  const canSaveKey = Boolean(selected?.connect) && apiKey.trim().length > 0 && dataTermsConfirmed;
  const canSaveToken = tokenValue.trim().length > 0 && dataTermsConfirmed;

  const captureProviderCredential = useCallback(async (input: {
    value: string;
    provider: string;
    label: string;
    title: string;
    kind?: VaultItemKind;
    description?: string;
  }): Promise<VaultRef> => {
    if (projectGuard.disabled || !projectId || !vault) {
      throw new Error(projectGuard.reason ?? "Project scope is still loading");
    }
    const captured = await vault.create(
      {
        kind: input.kind ?? "api-key",
        title: input.title,
        description: input.description ?? `Credential for the ${input.provider} provider.`,
        tags: ["provider", input.provider],
        aliases: [input.provider, `${input.provider}:${input.label}`],
        provenance: {
          sourceType: "provider-ui-capture",
          sourceId: `provider-connect:${input.provider}:${input.label}`,
          sourceName: `${input.provider}:${input.label}`,
          provider: input.provider,
          accountHint: input.label,
          consumers: [`provider:${input.provider}`],
        },
      },
      input.value,
    );
    return captured.item.ref;
  }, [projectGuard.disabled, projectGuard.reason, projectId, vault]);

  const discardCustomCredential = useCallback(() => {
    if (!cpCredentialRef) return;
    const staleRef = cpCredentialRef;
    setCpCredentialRef(null);
    const capturedProjectId = cpCredentialProjectId;
    setCpCredentialProjectId(null);
    if (!capturedProjectId) return;
    void createVaultApi(gw, { projectId: capturedProjectId }).delete(staleRef).catch(() => {});
  }, [cpCredentialProjectId, cpCredentialRef, gw]);

  // Auto-select provider on mount when initialProviderId is set.
  const autoSelectedRef = useRef(false);
  // The account the last connect or sign-in wrote, handed to onSuccess.
  const connectedRef = useRef<ProviderConnected | undefined>(undefined);

  const proceedSelect = (provider: ProviderDef) => {
    setSelected(provider);
    setApiKey("");
    setEndpointBaseUrl(provider.defaultBaseUrl ?? "");
    setOnPlan(undefined);
    setTokenValue("");
    setCallbackUrl("");
    setErrorMsg(null);
    setOauthAuthUrl(null);
    setOauthSessionId(null);
    if (provider.auth === "cli-only") {
      setPhase("cli-instructions");
    } else if (provider.auth === "paste-token") {
      setPhase("enter-token");
    } else if (provider.auth === "browser-oauth") {
      void startOAuthFlow(provider);
    } else {
      setPhase("enter-key");
    }
  };

  const handleSelect = (provider: ProviderDef) => {
    // No pre-screen: the subscription caveat + authorization-code hint render
    // inline on the sign-in screen (oauth-flow phase) instead of a gate modal.
    proceedSelect(provider);
  };

  const handleSelectOther = () => {
    setSelected(null);
    setErrorMsg(null);
    setPhase("custom-provider");
  };

  const handleBack = () => {
    setPhase("select");
    setSelected(null);
    setApiKey("");
    setTokenValue("");
    setCallbackUrl("");
    setOauthAuthUrl(null);
    setOauthSessionId(null);
    setOauthFlowType("redirect");
    setErrorMsg(null);
  };

  const handleBackToMore = () => {
    setPhase("more-providers");
    setSelected(null);
    setApiKey("");
    setErrorMsg(null);
  };

  // Capture API keys over the isolated HTTP backchannel, then link only the ref.
  const handleSaveKey = useCallback(async () => {
    if (projectGuard.disabled || !projectId || !vault || !canSaveKey || !selected?.connect) return;
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);

    let capturedRef: VaultRef | undefined;
    let discardCapturedRef = false;
    try {
      const providerId = selected.connect.providerId ?? selected.id;
      const label = selected.connect.label ?? "default";
      capturedRef = await captureProviderCredential({
        value: apiKey.trim(),
        provider: providerId,
        label,
        title: `${selected.name} credential`,
      });
      const connectRes = await gw.request("providers.connect", {
        provider: {
          id: providerId,
          type: selected.connect.type,
          ...(selectedEndpoints && endpointBaseUrl ? { baseUrl: endpointBaseUrl } : {}),
        },
        credentialRef: capturedRef,
        projectId,
        ...(selected.connect.label ? { profileLabel: selected.connect.label } : {}),
        ...(selectedAccount?.accountPlan ? { accountPlan: onPlan } : {}),
        // Nothing the key can bill for is used until the last step of adding confirms it.
        holdBillingUses: true,
      });
      if (!connectRes.ok) {
        // Only a pre-link validation rejection is guaranteed not to have
        // committed the auth profile. Later structured failures and transport
        // errors are ambiguous, so the runtime marks the safe case explicitly.
        discardCapturedRef = connectRes.error?.details?.safeToDiscardCredentialRef === true;
        throw new Error(connectRes.error?.message ?? "Failed to connect provider");
      }

      setApiKey("");
      connectedRef.current = connectedAccount(connectRes.payload, false);
      await gw.request("models.flushCaches", {}).catch(() => {});
      setPhase("restarting");
    } catch (err) {
      if (capturedRef && discardCapturedRef) await vault.delete(capturedRef).catch(() => {});
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [apiKey, canSaveKey, captureProviderCredential, endpointBaseUrl, gw, onPlan, projectGuard.disabled, projectId, selected, selectedAccount?.accountPlan, selectedEndpoints, vault]);

  // Save a custom provider connection and link only its captured vault ref.
  const canSaveCustom = cpName.trim().length > 0 && cpBaseUrl.trim().length > 0 && dataTermsConfirmed;
  const canTestCustom = cpBaseUrl.trim().length > 0;

  const handleTestCustomProvider = useCallback(async () => {
    if (projectGuard.disabled || !projectId || !canTestCustom) return;
    setCpTestStatus("testing");
    setCpTestMessage("");
    setCpTestRaw(null);
    setCpTestShowRaw(false);
    const startMs = Date.now();

    try {
      const isOllama = cpApiType === "ollama";
      const base = stripApiSuffix(cpBaseUrl.trim(), isOllama);
      const key = cpApiKey.trim();
      const baseUrl = isOllama ? base : openaiBaseUrl(cpBaseUrl);
      const providerId = providerIdFromName(cpName) || "custom-provider";
      let credentialRef = cpCredentialRef;
      if (key && !credentialRef) {
        credentialRef = await captureProviderCredential({
          value: key,
          provider: providerId,
          label: "default",
          title: `${cpName.trim() || providerId} credential`,
        });
        setCpCredentialRef(credentialRef);
        setCpCredentialProjectId(projectId);
        setCpApiKey("");
      }

      // Discover the live model list via the purpose-built RPC (it resolves the
      // ollama /api/tags vs OpenAI-compatible /models shape and is fail-open).
      // This is the "discover, then confirm" list the operator sees before save.
      const discRes = await gw.request("providers.discover", {
        provider: {
          id: providerId,
          type: isOllama ? "ollama" : "openai_compat",
          api: isOllama ? "ollama" : "openai-completions",
          baseUrl,
        },
        ...(credentialRef ? { credentialRef } : {}),
        projectId,
      });
      if (!discRes.ok) {
        setCpTestRaw(JSON.stringify(discRes, null, 2));
        throw new Error(discRes.error?.message ?? "Could not discover models");
      }
      const disc = (discRes.payload as { result?: DiscoverResult }).result;
      const availableModels = disc?.models ?? [];
      setCpDiscovered(availableModels);
      if (availableModels.length === 0) {
        throw new Error(
          disc?.authRequired
            ? "Endpoint reachable but the key was rejected (401/403)."
            : (disc?.error ?? "No models found at this endpoint."),
        );
      }
      const latencyMs = Date.now() - startMs;
      setCpTestStatus("ok");
      setCpTestMessage(`${availableModels.length} model${availableModels.length === 1 ? "" : "s"} found · ${latencyMs}ms`);
    } catch (err) {
      setCpTestStatus("fail");
      setCpTestMessage(err instanceof Error ? err.message : String(err));
    }
  }, [canTestCustom, captureProviderCredential, cpApiKey, cpApiType, cpBaseUrl, cpCredentialRef, cpName, gw, projectGuard.disabled, projectId]);

  const handleSaveCustomProvider = useCallback(async () => {
    if (projectGuard.disabled || !projectId || !canSaveCustom) return;
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);

    try {
      const providerId = providerIdFromName(cpName);
      const isOllama = cpApiType === "ollama";
      const base = stripApiSuffix(cpBaseUrl.trim(), isOllama);
      const enteredKey = cpApiKey.trim();
      const api = isOllama ? "ollama" : "openai-completions";
      const baseUrl = isOllama ? base : openaiBaseUrl(cpBaseUrl);
      let credentialRef = cpCredentialRef;
      if (!isOllama && !credentialRef) {
        credentialRef = await captureProviderCredential({
          value: enteredKey || `${providerId}-local`,
          provider: providerId,
          label: "default",
          title: `${cpName.trim()} credential`,
          description: enteredKey
            ? `Credential for the ${cpName.trim()} provider.`
            : `Compatibility marker for the keyless ${cpName.trim()} endpoint.`,
        });
        setCpCredentialRef(credentialRef);
        setCpCredentialProjectId(projectId);
        setCpApiKey("");
      }

      const provider = {
        id: providerId,
        type: isOllama ? "ollama" : "openai_compat",
        baseUrl,
        api,
        enabled: true,
        discovery: true,
      };
      const saveRes = isOllama
        ? await gw.request("providers.set", { provider })
        : await gw.request("providers.connect", {
            provider,
            credentialRef,
            projectId,
            holdBillingUses: true,
          });
      if (!saveRes.ok) {
        throw new Error(saveRes.error?.message ?? "Failed to save provider connection");
      }
      connectedRef.current = connectedAccount(saveRes.payload, false);

      // Flush model/provider caches so discovery re-runs for the custom
      // provider -- no runtime restart.
      await gw.request("models.flushCaches", {}).catch(() => {});

      setPhase("restarting");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [canSaveCustom, captureProviderCredential, cpApiKey, cpApiType, cpBaseUrl, cpCredentialRef, cpName, gw, projectGuard.disabled, projectId]);

  // Future paste-token providers use the same isolated capture path as API keys.
  const handleSaveToken = useCallback(async () => {
    if (projectGuard.disabled || !projectId || !canSaveToken || !selected?.tokenProvider || !selected.connect) return;
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);

    try {
      const providerId = selected.connect.providerId ?? selected.tokenProvider;
      const label = selected.connect.label ?? "default";
      const credentialRef = await captureProviderCredential({
        value: tokenValue.trim(),
        provider: providerId,
        label,
        title: `${selected.name} token`,
        kind: "secret-text",
      });
      setTokenValue("");
      const res = await gw.request("providers.connect", {
        provider: { id: providerId, type: selected.connect.type },
        credentialRef,
        projectId,
        ...(selected.connect.label ? { profileLabel: selected.connect.label } : {}),
        holdBillingUses: true,
      });

      if (!res.ok) {
        throw new Error(res.error?.message ?? "Failed to save auth token");
      }
      connectedRef.current = connectedAccount(res.payload, true);

      setPhase("restarting");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [canSaveToken, captureProviderCredential, gw, projectGuard.disabled, projectId, selected, tokenValue]);

  // Every sign-in failure lands here and stays on screen until the operator
  // goes Back, starts again or closes the dialog.
  const failSignIn = useCallback((message: string) => {
    setPhase("error");
    setErrorMsg(message);
  }, []);

  // Start browser OAuth flow (ChatGPT / Claude / xAI).
  const startOAuthFlow = useCallback(async (provider: ProviderDef) => {
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);
    let res: ResponseFrame;
    try {
      res = await gw.request("onboard.oauth.start", {
        provider: provider.oauthProvider,
        // Reconnect intent (#485): lets the callback rebind or retire the
        // originating row instead of silently creating a parallel profile.
        ...(initialProfileId ? { profileId: initialProfileId } : {}),
      });
    } catch (err) {
      failSignIn(signInNoAnswerMessage("start", err));
      return;
    }
    if (!res.ok) {
      failSignIn(res.error?.message ?? "Player One could not start the sign-in and gave no reason. Try again.");
      return;
    }
    const payload = res.payload as { authUrl?: string; sessionId?: string; flowType?: string } | undefined;
    if (!payload?.authUrl || !payload.sessionId) {
      failSignIn("Player One started the sign-in but did not send the address to sign in at. Try again.");
      return;
    }
    setOauthAuthUrl(payload.authUrl);
    setOauthSessionId(payload.sessionId);
    setOauthFlowType((payload.flowType as "redirect" | "code") ?? "redirect");
    setPhase("oauth-flow");
  }, [failSignIn, gw, initialProfileId]);

  // Auto-select on mount when initialProviderId is provided.
  // A generic card's id resolves once the connectable list has loaded.
  useEffect(() => {
    if (!initialProviderId || autoSelectedRef.current) return;
    const match = [...ALL_PROVIDER_DEFS, ...genericDefs].find((p) => p.id === initialProviderId);
    if (match) {
      autoSelectedRef.current = true;
      handleSelect(match);
    }
  }, [initialProviderId, genericDefs]); // eslint-disable-line react-hooks/exhaustive-deps

  // Finish the browser sign-in: send the pasted code or address to the runtime.
  // The dialog closes as a success ONLY on the runtime's confirmation, which
  // names the row it wrote and where it landed. A refusal shows the runtime's
  // own words; silence (a timeout, a dropped connection) says so, and that the
  // sign-in may have gone through regardless.
  const handleOAuthComplete = useCallback(async (urlOverride?: string) => {
    const url = (urlOverride ?? callbackUrl).trim();
    if (!oauthSessionId || !url) return;
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);
    let res: ResponseFrame;
    setFinishing(true);
    try {
      res = await gw.request("onboard.oauth.callback", {
        sessionId: oauthSessionId,
        callbackUrl: url,
        // Names the row for the runtime's record if the pending sign-in is
        // gone (a restart), since the session that knew it is what is missing.
        ...(initialProfileId ? { profileId: initialProfileId } : {}),
      });
    } catch (err) {
      failSignIn(signInNoAnswerMessage("finish", err));
      return;
    } finally {
      setFinishing(false);
    }
    if (!res.ok) {
      failSignIn(res.error?.message ?? "The sign-in failed and Player One gave no reason. Start the sign-in again.");
      return;
    }
    if (!isConfirmedSignIn(res.payload)) {
      failSignIn(
        "Player One answered without confirming the sign-in. Check this account's card: if it still needs signing in, start the sign-in again.",
      );
      return;
    }
    connectedRef.current = connectedAccount(res.payload, true);
    setPhase("restarting");
  }, [callbackUrl, failSignIn, gw, initialProfileId, oauthSessionId]);

  const handleRetry = () => {
    if (selected?.auth === "paste-token") {
      setPhase("enter-token");
    } else if (selected?.auth === "browser-oauth") {
      setCallbackUrl("");
      setErrorMsg(null);
      void startOAuthFlow(selected);
      return;
    } else {
      setPhase("enter-key");
    }
    setErrorMsg(null);
  };

  // In embedded mode, auto-trigger onSuccess when reaching "restarting" phase.
  const restartingRef = useRef(false);
  if (embedded && phase === "restarting" && !restartingRef.current) {
    restartingRef.current = true;
    setTimeout(() => {
      onSuccess?.(connectedRef.current);
      recheck();
      restartingRef.current = false;
    }, 1500);
  }

  // Full-screen mode: while in "restarting" phase and connected, poll
  // recheck() until credentials appear.  The runtime may need several seconds
  // after restart before onboard.status reports the new profile.
  const { status: gwStatus } = useGatewayStatus();
  const recheckIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    if (!embedded && phase === "restarting" && gwStatus === "connected") {
      // Start polling every 2s (first check after 1s).
      const poll = () => recheck();
      const t = setTimeout(poll, 1000);
      const interval = setInterval(poll, 2000);
      recheckIntervalRef.current = interval;
      return () => { clearTimeout(t); clearInterval(interval); };
    }
    // Clean up if we leave restarting phase or disconnect.
    if (recheckIntervalRef.current) {
      clearInterval(recheckIntervalRef.current);
      recheckIntervalRef.current = null;
    }
  }, [gwStatus, phase, embedded, recheck]);

  const oauthProviderName =
    selected?.oauthProvider === "anthropic"
      ? "Anthropic"
      : selected?.oauthProvider === "xai"
        ? "xAI"
        : "ChatGPT";

  const phaseContent = (
    <>

          {/* Phase: select provider */}
          {phase === "select" && (
            <div className="space-y-2">
              {PROVIDERS_SUBSCRIPTION.map((p) => (
                <ProviderCard key={p.id} provider={p} offers={offersFor(p)} onClick={() => handleSelect(p)} />
              ))}
              <div className="py-2"><div className="border-t border-border" /></div>
              {PROVIDERS_OTHER.map((p) => (
                <ProviderCard key={p.id} provider={p} offers={offersFor(p)} onClick={() => handleSelect(p)} />
              ))}
              <div className="pt-2">
                <button
                  onClick={() => setPhase("more-providers")}
                  className="w-full text-center text-xs text-muted-foreground hover:text-foreground transition-colors py-1"
                >
                  More providers (API key)&hellip;
                </button>
              </div>
            </div>
          )}

          {/* Phase: more providers (API key alternatives) */}
          {phase === "more-providers" && (
            <div className="space-y-2">
              <CostWarning />
              {API_KEY_PROVIDERS.map((p) => (
                <ProviderCard key={p.id} provider={p} offers={offersFor(p)} onClick={() => handleSelect(p)} />
              ))}
              {genericDefs.map((p) => (
                <ProviderCard key={p.id} provider={p} offers={offersFor(p)} onClick={() => handleSelect(p)} />
              ))}
              <ProviderCard
                provider={{
                  id: "__custom",
                  name: "Custom provider",
                  description: "OpenAI-compatible API (base URL + key)",
                  color: "bg-muted text-muted-foreground",
                }}
                icon={<Globe className="w-4 h-4" />}
                onClick={() => {
                  setCpName(""); setCpBaseUrl(""); setCpApiKey(""); setCpModelId("");
                  setCpApiType("openai"); setCpTestStatus("idle"); setCpTestMessage("");
                  setErrorMsg(null); setPhase("custom-provider");
                }}
              />
              <div className="pt-2">
                <button
                  onClick={handleBack}
                  className="w-full text-center text-xs text-muted-foreground hover:text-foreground transition-colors py-1"
                >
                  &larr; Back
                </button>
              </div>
            </div>
          )}

          {/* Phase: paste token (subscription auth) */}
          {phase === "enter-token" && selected && (
            <div className="space-y-5">
              {selected.tokenInstructions && selected.tokenInstructions.length > 0 && (
                <div className="space-y-2">
                  {selected.tokenInstructions.map((line, i) => (
                    <p key={i} className="text-sm text-muted-foreground">{line}</p>
                  ))}
                </div>
              )}

              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">
                  Setup token
                </label>
                <div className="relative">
                  <input
                    type={showKey ? "text" : "password"}
                    value={tokenValue}
                    disabled={projectGuard.disabled}
                    onChange={(e) => setTokenValue(e.target.value)}
                    placeholder={selected.placeholder || "Paste your token"}
                    autoFocus
                    className={inputCls + " pr-10 font-mono"}
                    onKeyDown={(e) => { if (e.key === "Enter" && canSaveToken) void handleSaveToken(); }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    tabIndex={-1}
                  >
                    {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {selected.tokenHint && (
                  <p className="text-xs text-muted-foreground">{selected.tokenHint}</p>
                )}
              </div>

              {dataTermsKind && (
                <ProviderDataTermsConsent
                  providerName={selected.name}
                  judgement={selected.judgement}
                  kind={dataTermsKind}
                  checked={dataTermsConfirmed}
                  onChange={handleDataTermsChange}
                  links={dataTermsLinks(selectedLinks, dataTermsKind)}
                />
              )}

              <div className="flex gap-3">
                <button
                  onClick={handleBack}
                  className="px-4 h-11 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
                >
                  Back
                </button>
                <ProjectActionGuardTooltip reason={projectGuard.reason} className="flex-1">
                  <button
                    onClick={() => void handleSaveToken()}
                    disabled={projectGuard.disabled || !canSaveToken}
                    className="h-11 w-full rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 transition-opacity"
                  >
                    Save and connect
                  </button>
                </ProjectActionGuardTooltip>
              </div>
            </div>
          )}

          {/* Phase: browser OAuth flow (ChatGPT / Anthropic) */}
          {phase === "oauth-flow" && selected && oauthAuthUrl && (
            <div className="space-y-4">
              {notice && (
                <Notice role="status" tone="danger" accent>
                  <NoticeText>{notice}</NoticeText>
                </Notice>
              )}
              {/* Merged from the old pre-sign-in gate modal: the subscription
                  caveat and authorization-code guidance now render
                  inline on the sign-in screen itself. */}
              {selected.subscriptionWarning && (
                <p className="text-sm text-muted-foreground leading-relaxed">
                  {selected.subscriptionWarning}
                </p>
              )}
              {selected.oauthInstructions && oauthFlowType !== "redirect" && (
                <ol className="space-y-1.5 list-decimal list-inside">
                  {selected.oauthInstructions.map((line, i) => (
                    <li key={i} className="text-sm text-muted-foreground">{line}</li>
                  ))}
                </ol>
              )}
              {selected.connectHint && oauthFlowType !== "redirect" && (
                <p className="text-sm text-muted-foreground leading-relaxed">
                  {selected.connectHint}
                </p>
              )}

              {dataTermsKind && (
                <ProviderDataTermsConsent
                  providerName={oauthProviderName}
                  kind={dataTermsKind}
                  checked={dataTermsConfirmed}
                  onChange={handleDataTermsChange}
                  links={dataTermsLinks(selectedLinks, dataTermsKind)}
                />
              )}

              {!dataTermsConfirmed ? (
                <button
                  type="button"
                  disabled
                  className="flex items-center justify-center gap-2 w-full h-11 rounded-lg bg-foreground text-background text-sm font-semibold opacity-40 cursor-not-allowed"
                >
                  {`Sign in with ${oauthProviderName}`}
                  <ExternalLink aria-hidden="true" className="w-4 h-4" />
                </button>
              ) : oauthFlowType === "redirect" ? (
                <button
                  ref={redirectWarningTriggerRef}
                  type="button"
                  onClick={() => {
                    setShowRedirectWarning(true);
                    setRedirectWarningPhase("words");
                    setVisibleWords(0);
                  }}
                  className="flex items-center justify-center gap-2 w-full h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
                >
                  {`Sign in with ${oauthProviderName}`}
                  <ExternalLink aria-hidden="true" className="w-4 h-4" />
                </button>
              ) : (
                <a
                  href={oauthAuthUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-center gap-2 w-full h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
                >
                  {`Sign in with ${oauthProviderName}`}
                  <ExternalLink className="w-4 h-4" />
                </a>
              )}

              {/* Redirect warning dialog. It must portal outside the provider dialog,
                  whose transform would otherwise constrain a fixed descendant. */}
              <Dialog
                open={showRedirectWarning}
                onOpenChange={(open) => {
                  if (!open) closeRedirectWarning();
                }}
              >
                <DialogContent
                  className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto overscroll-contain sm:max-w-sm"
                  onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    redirectWarningTriggerRef.current?.focus();
                  }}
                >
                  <DialogHeader className="sr-only">
                    <DialogTitle>Before You Sign In</DialogTitle>
                    <DialogDescription>
                      Instructions for completing ChatGPT sign-in after the browser redirect.
                    </DialogDescription>
                  </DialogHeader>

                    {/* Phase 1: Animated words */}
                    {redirectWarningPhase === "words" && (
                        <p className="text-lg font-semibold text-foreground text-center py-8">
                          {REDIRECT_WARNING_WORDS.map((word, i) => (
                            <span
                              key={i}
                              className="transition-opacity duration-200 motion-reduce:transition-none"
                              style={{ opacity: i < visibleWords ? 1 : 0 }}
                            >
                              {word}{" "}
                            </span>
                          ))}
                        </p>
                    )}

                    {/* Phase 2: Two buttons */}
                    {redirectWarningPhase === "buttons" && (
                      <div className="space-y-4 py-4">
                        <p className="text-lg font-semibold text-foreground text-center">
                          When it FAILS, copy the URL
                        </p>
                        <div className="flex flex-col gap-3">
                          <button
                            type="button"
                            onClick={() => {
                              closeRedirectWarning();
                              window.open(oauthAuthUrl!, "_blank", "noopener,noreferrer");
                            }}
                            className="w-full h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
                          >
                            I won't freak out
                          </button>
                          <button
                            type="button"
                            onClick={() => setRedirectWarningPhase("explain")}
                            className="w-full h-11 rounded-lg text-sm font-medium border border-border text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                          >
                            I don’t understand
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Phase 3: Explanation */}
                    {redirectWarningPhase === "explain" && (
                      <div className="space-y-4">
                        <h3 className="text-sm font-semibold text-foreground">Here’s What Will Happen</h3>
                        <div className="space-y-3 text-sm text-muted-foreground">
                          <p>You’ll sign in to {oauthProviderName} in a new browser tab. That part is normal.</p>
                          <p>After you sign in, {oauthProviderName} will redirect your browser to a page that <strong className="text-foreground">won’t load</strong>. It will look broken: a connection error, a blank page or something similar.</p>
                          <p><strong className="text-foreground">This is expected.</strong> The page doesn’t need to load.</p>
                          <p>What you need is the <strong className="text-foreground">URL in your address bar</strong>. It will look something like:</p>
                          <code className="block text-xs bg-muted px-3 py-2 rounded-lg break-all">
                            http://localhost:1455/auth/callback?code=...&state=...
                          </code>
                          <p>Copy that entire URL and paste it back here.</p>
                        </div>
                        <div className="flex gap-3">
                          <button
                            type="button"
                            onClick={() => {
                              closeRedirectWarning();
                              window.open(oauthAuthUrl!, "_blank", "noopener,noreferrer");
                            }}
                            className="flex-1 h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
                          >
                            Got it, sign in
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              closeRedirectWarning();
                              handleBack();
                            }}
                            className="flex-1 h-11 rounded-lg text-sm font-medium border border-border text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                </DialogContent>
              </Dialog>

              <div className="space-y-2">
                <label className={`text-sm font-medium ${oauthFlowType === "code" ? "text-foreground" : "text-destructive"}`}>
                  {oauthFlowType === "code" ? "Your Authorization Code" : "Copy the broken url here"}
                </label>
                <input
                  type="text"
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                  placeholder={oauthFlowType === "code"
                    ? "Paste code here"
                    : "http://localhost:1455/auth/callback?code=...&state=..."}
                  autoFocus
                  className={inputCls + (oauthFlowType === "code" ? "" : " font-mono text-xs")}
                  onKeyDown={(e) => { if (e.key === "Enter" && callbackUrl.trim()) void handleOAuthComplete(); }}
                  onPaste={(e) => {
                    const pasted = e.clipboardData.getData("text");
                    if (pasted.length > 5) {
                      e.preventDefault();
                      setCallbackUrl(pasted);
                      void handleOAuthComplete(pasted);
                    }
                  }}
                />
              </div>

              <div className="flex gap-3">
                <button
                  onClick={handleBack}
                  className="px-4 h-11 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
                >
                  Back
                </button>
                <button
                  onClick={() => void handleOAuthComplete()}
                  disabled={!callbackUrl.trim() || !dataTermsConfirmed}
                  className="flex-1 h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 disabled:opacity-40 transition-opacity"
                >
                  Complete setup
                </button>
              </div>
            </div>
          )}

          {/* Phase: CLI instructions (OAuth -- requires interactive CLI) */}
          {phase === "cli-instructions" && selected && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {selected.name} requires an interactive sign-in on the runtime host.
                Run the following command:
              </p>
              <div className="space-y-2">
                {selected.cliCommands?.map((cmd) => (
                  <CopyBox key={cmd} text={cmd} />
                ))}
              </div>
              {selected.cliHint && (
                <p className="text-xs text-muted-foreground">{selected.cliHint}</p>
              )}
              <p className="text-xs text-muted-foreground">
                After the command completes, this screen will update
                automatically.
              </p>
              <p className="text-xs text-muted-foreground leading-relaxed" data-provider-data-terms-note>
                {selected.name} handles your data under its own terms, not Player One's. Check how it uses your data,
                including whether it trains on it, before you sign in.{" "}
                {providerDataTermsCopy(selected.name, "subscription").detail}
              </p>
              <button
                onClick={handleBack}
                className="px-4 h-11 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
              >
                Back
              </button>
            </div>
          )}

          {/* Phase: enter API key */}
          {phase === "enter-key" && selected && (
            <div className="space-y-4">
              {!SUBSCRIPTION_PROVIDER_IDS.has(selected.id) && <CostWarning />}
              {selected.apiKeyWarning && (
                <div className="flex gap-2.5 rounded-lg border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] px-3.5 py-3">
                  <AlertTriangle className="w-4 h-4 text-[hsl(var(--status-warn))] shrink-0 mt-0.5" />
                  <p className="text-xs text-amber-900 dark:text-amber-200/80 leading-relaxed">
                    {selected.apiKeyWarning}
                  </p>
                </div>
              )}

              {selectedKeyHelp && (
                <p className="text-sm text-muted-foreground leading-relaxed">
                  <a
                    href={selectedKeyHelp.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
                  >
                    {selectedKeyHelp.linkText}
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                  {selectedKeyHelp.hint && <>{" "}{selectedKeyHelp.hint}</>}
                </p>
              )}

              <ProviderAccountNotesBox notes={selectedAccount} />

              {selectedEndpoints && (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium text-foreground">Region</legend>
                  <p className="text-xs text-muted-foreground">Choose the region your key was created in.</p>
                  <div className="space-y-1.5">
                    {selectedEndpoints.map((endpoint) => (
                      <label key={endpoint.baseUrl} className="flex min-w-0 items-center gap-2.5 text-sm text-foreground">
                        <input
                          type="radio"
                          name="provider-endpoint"
                          value={endpoint.baseUrl}
                          checked={endpointBaseUrl === endpoint.baseUrl}
                          disabled={projectGuard.disabled}
                          onChange={() => setEndpointBaseUrl(endpoint.baseUrl)}
                          className="h-4 w-4 shrink-0 accent-foreground"
                        />
                        <span className="shrink-0">{endpoint.label}</span>
                        <span className="truncate font-mono text-xs text-muted-foreground">{endpoint.baseUrl}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}

              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">
                  API key
                </label>
                <div className="relative">
                  <input
                    type={showKey ? "text" : "password"}
                    value={apiKey}
                    disabled={projectGuard.disabled}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={selected.placeholder || "Paste your API key"}
                    autoFocus
                    className={inputCls + " pr-10 font-mono"}
                    onKeyDown={(e) => { if (e.key === "Enter" && canSaveKey) void handleSaveKey(); }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    tabIndex={-1}
                  >
                    {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Sent directly to the encrypted vault. Provider setup receives only a reference.
                </p>
              </div>

              {selectedAccount?.accountPlan && (
                <div className="flex items-start justify-between gap-3 rounded-lg border border-border px-3.5 py-3">
                  <div className="space-y-0.5">
                    <label htmlFor={planSwitchId} className="text-sm font-medium text-foreground">
                      This account is on a plan
                    </label>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Turn this on if this {selected.name} account is paid by a flat fee rather than per use.
                    </p>
                  </div>
                  <Switch
                    id={planSwitchId}
                    checked={onPlan}
                    disabled={projectGuard.disabled}
                    onCheckedChange={setOnPlan}
                  />
                </div>
              )}

              {dataTermsKind && (
                <ProviderDataTermsConsent
                  providerName={selected.name}
                  judgement={selected.judgement}
                  kind={dataTermsKind}
                  checked={dataTermsConfirmed}
                  onChange={handleDataTermsChange}
                  links={dataTermsLinks(selectedLinks, dataTermsKind)}
                />
              )}

              <div className="flex gap-3">
                <button
                  onClick={selected.generic || API_KEY_PROVIDERS.some((p) => p.id === selected.id) ? handleBackToMore : handleBack}
                  className="px-4 h-11 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
                >
                  Back
                </button>
                <ProjectActionGuardTooltip reason={projectGuard.reason} className="flex-1">
                  <button
                    onClick={() => void handleSaveKey()}
                    disabled={projectGuard.disabled || !canSaveKey}
                    className="h-11 w-full rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 transition-opacity"
                  >
                    Save provider
                  </button>
                </ProjectActionGuardTooltip>
              </div>

              {selectedLinks?.pricing || selectedLinks?.docs ? (
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {selectedLinks.pricing && (
                    <a
                      href={selectedLinks.pricing}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                    >
                      {selected.name} pricing
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                  {selectedLinks.docs && (
                    <a
                      href={selectedLinks.docs}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                    >
                      {selected.name} API reference
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              ) : (
                selected.docsUrl && (
                  <a
                    href={selected.docsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {selected.name} documentation
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )
              )}
            </div>
          )}

          {/* Phase: custom provider (base URL + API key) */}
          {phase === "custom-provider" && (
            <div className="space-y-4">
              <CostWarning />
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">Provider name</label>
                <input
                  type="text"
                  value={cpName}
                  onChange={(e) => {
                    discardCustomCredential();
                    setCpName(e.target.value);
                  }}
                  placeholder="e.g. My Provider"
                  autoFocus
                  className={inputCls}
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">API type</label>
                <div className="flex gap-1 p-0.5 bg-muted rounded-lg">
                  <button
                    type="button"
                    onClick={() => { discardCustomCredential(); setCpApiType("openai"); setCpTestStatus("idle"); setCpTestMessage(""); setCpDiscovered(null); }}
                    className={`flex-1 px-3 py-1.5 rounded-xl text-xs font-medium transition-colors ${
                      cpApiType === "openai" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    OpenAI-compatible
                  </button>
                  <button
                    type="button"
                    onClick={() => { discardCustomCredential(); setCpApiType("ollama"); setCpTestStatus("idle"); setCpTestMessage(""); setCpDiscovered(null); }}
                    className={`flex-1 px-3 py-1.5 rounded-xl text-xs font-medium transition-colors ${
                      cpApiType === "ollama" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Ollama
                  </button>
                </div>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">Base URL</label>
                <input
                  type="text"
                  value={cpBaseUrl}
                  onChange={(e) => setCpBaseUrl(e.target.value)}
                  placeholder={cpApiType === "ollama" ? "https://my-domain.com:11434" : "https://api.example.com"}
                  className={inputCls + " font-mono text-xs"}
                />
                <p className="text-xs text-muted-foreground">
                  {cpApiType === "ollama"
                    ? "Base URL only, without /api (e.g. https://my-server:11434)."
                    : "Host URL without /v1 or /chat/completions (e.g. https://api.example.com). A trailing /v1 is tolerated."}
                </p>
                {cpApiType === "ollama" && (
                  <p className="text-xs text-muted-foreground italic">
                    Note: there is an Ollama Cloud provider also, use that if needed.
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">
                  API key
                </label>
                <div className="relative">
                  <input
                    type={showKey ? "text" : "password"}
                    value={cpApiKey}
                    disabled={projectGuard.disabled}
                    onChange={(e) => {
                      discardCustomCredential();
                      setCpApiKey(e.target.value);
                    }}
                    placeholder={cpApiType === "ollama" ? "a1b2c3d4e5f6..." : "sk-..."}
                    className={inputCls + " pr-10 font-mono"}
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    tabIndex={-1}
                  >
                    {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
              {/* Test connection */}
              <div className="space-y-2">
                <ProjectActionGuardTooltip reason={projectGuard.reason}>
                  <button
                    type="button"
                    onClick={() => void handleTestCustomProvider()}
                    disabled={projectGuard.disabled || !canTestCustom || cpTestStatus === "testing"}
                    className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {cpTestStatus === "testing" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : cpTestStatus === "ok" ? (
                      <Check className="w-3.5 h-3.5 text-green-500" aria-hidden="true" />
                    ) : cpTestStatus === "fail" ? (
                      <X className="w-3.5 h-3.5 text-destructive" aria-hidden="true" />
                    ) : (
                      <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    Test connection
                  </button>
                </ProjectActionGuardTooltip>
                {cpTestStatus === "ok" && (
                  <div className="flex items-center gap-1.5 px-1">
                    <Check className="w-3 h-3 text-green-500 shrink-0" />
                    <span className="text-[11px] text-green-600">{cpTestMessage}</span>
                  </div>
                )}
                {cpTestStatus === "fail" && (
                  <div className="space-y-1 px-1">
                    <div className="flex items-center gap-1.5">
                      <X className="w-3 h-3 text-destructive shrink-0" />
                      <span className="text-[11px] text-destructive">{cpTestMessage}</span>
                      {cpTestRaw && (
                        <button
                          type="button"
                          onClick={() => setCpTestShowRaw((v) => !v)}
                          className="text-[10px] text-muted-foreground hover:text-foreground underline ml-1"
                        >
                          {cpTestShowRaw ? "hide" : "debug"}
                        </button>
                      )}
                    </div>
                    {cpTestShowRaw && cpTestRaw && (
                      <pre className="text-[10px] text-muted-foreground bg-muted rounded p-2 overflow-x-auto max-h-40 whitespace-pre-wrap break-all">
                        {cpTestRaw}
                      </pre>
                    )}
                  </div>
                )}
                {cpDiscovered && cpDiscovered.length > 0 && (
                  <div className="space-y-1 px-1">
                    <p className="text-[11px] text-muted-foreground">
                      Discovered {cpDiscovered.length} model{cpDiscovered.length === 1 ? "" : "s"} &mdash; the live list is kept up to date automatically:
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {cpDiscovered.slice(0, 30).map((m) => (
                        <span key={m} className="text-[10px] font-mono bg-muted rounded px-1.5 py-0.5">
                          {m}
                        </span>
                      ))}
                      {cpDiscovered.length > 30 && (
                        <span className="text-[10px] text-muted-foreground">+{cpDiscovered.length - 30} more</span>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {dataTermsKind && (
                <ProviderDataTermsConsent
                  providerName={cpName}
                  kind={dataTermsKind}
                  checked={dataTermsConfirmed}
                  onChange={handleDataTermsChange}
                  links={dataTermsLinks(selectedLinks, dataTermsKind)}
                />
              )}

              <div className="flex gap-3">
                <button
                  onClick={handleBackToMore}
                  className="px-4 h-11 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
                >
                  Back
                </button>
                <ProjectActionGuardTooltip reason={projectGuard.reason} className="flex-1">
                  <button
                    onClick={() => void handleSaveCustomProvider()}
                    disabled={projectGuard.disabled || !canSaveCustom}
                    className="h-11 w-full rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 transition-opacity"
                  >
                    Save provider
                  </button>
                </ProjectActionGuardTooltip>
              </div>
            </div>
          )}

          {/* Phase: saving */}
          {phase === "saving" && (
            <div className="flex flex-col items-center gap-3 py-4">
              <Loader2 className="w-5 h-5 animate-spin text-primary" />
              <p className="text-sm text-muted-foreground">Updating runtime config&hellip;</p>
            </div>
          )}

          {/* Phase: restarting */}
          {phase === "restarting" && (
            <div className="flex flex-col items-center gap-3 py-4">
              <div className="w-10 h-10 rounded-full bg-green-500/10 flex items-center justify-center">
                <Check className="w-5 h-5 text-green-500" />
              </div>
              <p className="text-sm text-foreground font-medium">Config saved</p>
              <p className="text-sm text-muted-foreground">
                Applying your changes&hellip;
              </p>
              <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
            </div>
          )}

          {/* Phase: error */}
          {phase === "error" && (
            <div className="space-y-4">
              <Notice role="alert" tone="danger" accent>
                <NoticeText>{errorMsg ?? "An unknown error occurred."}</NoticeText>
              </Notice>
              <div className="flex gap-3">
                <button
                  onClick={handleBack}
                  className="px-4 h-11 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
                >
                  Back
                </button>
                <button
                  onClick={handleRetry}
                  className="flex-1 h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
                >
                  {selected?.auth === "browser-oauth" ? "Start sign-in again" : "Try again"}
                </button>
              </div>
            </div>
          )}
    </>
  );

  if (embedded) {
    return <div className="space-y-6">{phaseContent}</div>;
  }

  return (
    <GateScreen contentClassName="max-w-lg">
      <div className="bg-card border border-border rounded-xl p-8 space-y-6">
        {/* Icon */}
        <div className="flex justify-center">
          <div className="w-16 h-16 rounded-lg bg-brand-icon/12 flex items-center justify-center">
            <Sparkles className="w-8 h-8 text-brand-icon" />
          </div>
        </div>

        {/* Title */}
        <div className="text-center">
          <h2 className="text-lg font-semibold text-foreground">
            {selected ? `Add ${selected.name}` : "Add an account"}
          </h2>
          <p className="text-sm text-muted-foreground mt-1">
            Your runtime needs an LLM provider to power agents.
          </p>
        </div>

        {phaseContent}
      </div>
    </GateScreen>
  );
}

// ---------------------------------------------------------------------------
// Shared input class
// ---------------------------------------------------------------------------

const inputCls =
  "w-full h-11 rounded-lg border border-border bg-background px-3.5 text-sm placeholder:text-muted-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/20";

// ---------------------------------------------------------------------------
// Cost warning banner
// ---------------------------------------------------------------------------

function CostWarning() {
  return (
    <div className="flex gap-2.5 rounded-lg border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] px-3.5 py-3">
      <AlertTriangle className="w-4 h-4 text-[hsl(var(--status-warn))] shrink-0 mt-0.5" />
      <p className="text-xs text-amber-900 dark:text-amber-200/80 leading-relaxed">
        <span className="font-semibold text-amber-950 dark:text-[hsl(var(--status-warn))]">Agents burn through tokens fast.</span>{" "}
        Subscription services like Claude Code, ChatGPT, xAI and Kimi Code are subsidised by
        their providers and typically cost 5–10x less than direct API keys for the
        same models.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Provider card
// ---------------------------------------------------------------------------

function ProviderCard({
  provider,
  icon,
  offers,
  onClick,
}: {
  provider: Pick<ProviderDef, "id" | "name" | "description" | "color" | "logoSrc">;
  icon?: React.ReactNode;
  /** The kinds of model the provider offers, from its catalogue file. */
  offers?: readonly ProviderOfferKind[];
  onClick: () => void;
}) {
  const initials = provider.name.slice(0, 2).toUpperCase();

  return (
    <button
      onClick={onClick}
      data-provider-card={provider.id}
      className="w-full flex items-center justify-between gap-3 rounded-lg border border-border px-4 py-3 text-left hover:bg-accent transition-colors"
    >
      <div className="flex items-center gap-3 min-w-0">
        <ProviderLogo
          providerId={provider.id}
          src={provider.logoSrc}
          name={provider.name}
          className="w-9 h-9"
          fallbackClassName={provider.color}
          fallback={icon ?? initials}
        />
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">{provider.name}</div>
          <div className="text-xs text-muted-foreground truncate">{provider.description}</div>
          <ProviderOffersLine kinds={offers} />
        </div>
      </div>
      <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Copy box (reused from PairingPrompt pattern)
// ---------------------------------------------------------------------------

function CopyBox({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  };

  return (
    <button
      onClick={() => void handleCopy()}
      className="w-full flex items-center justify-between gap-2 bg-muted rounded-lg px-3 py-2.5 text-left hover:bg-muted/80 transition-colors group"
    >
      <code className="text-sm font-mono text-foreground truncate">{text}</code>
      {copied ? (
        <Check className="w-3.5 h-3.5 text-green-500 shrink-0" />
      ) : (
        <Copy className="w-3.5 h-3.5 text-muted-foreground group-hover:text-foreground shrink-0" />
      )}
    </button>
  );
}
