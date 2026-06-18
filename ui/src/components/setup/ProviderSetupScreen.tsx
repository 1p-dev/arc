import { useCallback, useEffect, useRef, useState } from "react";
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
import { ProviderLogo } from "@/components/ProviderLogo";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { refreshConnectedModels } from "@/monitors/hooks";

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
  /** For api-key providers: the env var to inject via config.patch. */
  envVar?: string;
  placeholder?: string;
  /** For api-key providers: a caveat shown in the enter-key modal, rendered in a
   *  warning box like CostWarning (e.g. a per-key usage limit). */
  apiKeyWarning?: string;
  /** For api-key providers: a "where to get your key" link + guidance shown in
   *  the enter-key modal (where to create an account and find the API key). */
  apiKeyHelp?: { url: string; linkText: string; hint?: string };
  /** For paste-token providers: the auth provider name for onboard.auth.token. */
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
  /** For cli-only providers: CLI commands the user must run on the gateway host. */
  cliCommands?: string[];
  cliHint?: string;
  /** Default model to set as agents.defaults.model.primary when this is the first provider connected. */
  defaultModel?: string;
  /** For providers that need a models.providers config entry (e.g. Ollama Cloud). */
  providerConfig?: {
    baseUrl: string;
    api: string;
  };
  /**
   * Connect through the CENTRALISED providers store (providers.connect) instead
   * of an env var: the key goes to auth-profiles and the connection to the
   * providers store. The gateway fills base URL / api / discovery mode from its
   * KNOWN_PROVIDERS registry, so the UI only passes the id + store `type`. A
   * curated built-in (e.g. zai) connects discovery:false and shows its CURATED
   * model list; see easyclaw/src/agents/providers/known-providers.ts.
   */
  connect?: { type: string };
}

/** Provider IDs that use subsidised subscription pricing (not per-token API billing). */
const SUBSCRIPTION_PROVIDER_IDS = new Set(["claude-code", "codex"]);

/** Fallback models when the browser can't fetch the catalogue (CORS). */
// Cloud Ollama is a curated STATIC subset -- we do NOT discover it live (no
// /api/tags call). This list is what the add flow writes; the gateway's
// the gateway then reconciles it to the canonical curated set (same ids, with
// full context/reasoning metadata) on the flush after save. Keep these ids in
// sync with CLOUD_OLLAMA in easyclaw/src/catalog/curated-models.ts (the curated
// source of truth -- the gateway registers those rows for dispatch + display).
const CLOUD_OLLAMA_FALLBACK_MODELS = [
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  { id: "gemini-3-flash-preview", name: "Gemini 3 Flash" },
  { id: "minimax-m3", name: "MiniMax M3" },
  { id: "kimi-k2.7-code", name: "Kimi K2.7 Code" },
  { id: "kimi-k2.6", name: "Kimi K2.6" },
  { id: "qwen3.5:397b", name: "Qwen 3.5 397B" },
  { id: "qwen3-vl:235b", name: "Qwen 3 VL 235B" },
  { id: "qwen3-coder:480b", name: "Qwen 3 Coder 480B" },
  { id: "qwen3-next:80b", name: "Qwen 3 Next 80B" },
  { id: "mistral-large-3:675b", name: "Mistral Large 3 675B" },
  { id: "devstral-2:123b", name: "Devstral 2 123B" },
  { id: "nemotron-3-ultra", name: "Nemotron 3 Ultra" },
  { id: "nemotron-3-super", name: "Nemotron 3 Super" },
  { id: "gemma4:31b", name: "Gemma 4 31B" },
  { id: "glm-5.1", name: "GLM 5.1" },
];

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
    defaultModel: "xai/grok-4.3",
    // Short pre-connect note: a subscription with fuzzy limits, plus the
    // sign-in quirk (the localhost redirect fails; copy the code).
    subscriptionWarning:
      "You need an X Premium or SuperGrok subscription. xAI doesn't publish exact usage limits, so they can vary.",
    connectHint: "After allowing, X will say \"can't connect\". Just copy the code.",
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
    defaultModel: "cloud-ollama/deepseek-v3.2",
    providerConfig: {
      baseUrl: "https://ollama.com",
      api: "ollama",
    },
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    description: "Access many models with one API key",
    color: "bg-brand-icon/12 text-brand-icon",
    auth: "api-key",
    envVar: "OPENROUTER_API_KEY",
    placeholder: "sk-or-...",
    defaultModel: "openrouter/anthropic/claude-opus-4-8",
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
    envVar: "ANTHROPIC_API_KEY",
    placeholder: "sk-ant-...",
    defaultModel: "anthropic/claude-opus-4-8",
  },
  {
    id: "openai-api",
    name: "OpenAI API key",
    description: "Direct API access (usage-based billing)",
    color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]",
    auth: "api-key",
    envVar: "OPENAI_API_KEY",
    placeholder: "sk-...",
    defaultModel: "openai/gpt-5.4",
  },
  {
    id: "google-api",
    name: "Google Gemini API key",
    description: "Direct API access (usage-based billing)",
    color: "bg-blue-500/10 text-blue-600",
    auth: "api-key",
    envVar: "GEMINI_API_KEY",
    placeholder: "AI...",
    defaultModel: "google/gemini-3.1-pro-preview",
  },
  {
    id: "xai-api",
    name: "xAI (Grok)",
    description: "Direct API access (usage-based billing)",
    color: "bg-neutral-500/10 text-neutral-600",
    auth: "api-key",
    envVar: "XAI_API_KEY",
    placeholder: "xai-...",
    defaultModel: "xai/grok-4.3",
  },
  {
    // Built-in Z.AI provider. Connects through the centralised providers store
    // (providers.connect), so the gateway registers the CURATED GLM catalogue
    // (glm-5 + the graded older tiers) rather than the operator hand-typing a
    // base URL. To get the FULL live model list instead, add z.ai as a custom
    // "Other" OpenAI-compatible provider (that path discovers all of /models).
    id: "zai",
    name: "Z.AI (GLM)",
    description: "Built-in Z.AI — curated GLM models (GLM-5, GLM-4.x)",
    color: "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]",
    auth: "api-key",
    placeholder: "Z.AI API key",
    defaultModel: "zai/glm-5",
    connect: { type: "openai_compat" },
    apiKeyWarning:
      "Each Z.AI API key can be used on one instance only. Use a separate key for each instance you connect.",
    apiKeyHelp: {
      url: "https://z.ai",
      linkText: "Create a Z.AI account",
      hint: "then click the API link in the top right of the page to create your key.",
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
  /** Called on successful auth in embedded mode. */
  onSuccess?: () => void;
  /** Reports the selected provider's display name (or null on the select list)
   *  so an embedding modal can title itself "Add <provider>" -- the embedded
   *  layout renders no title of its own. */
  onSelectedNameChange?: (name: string | null) => void;
  /** Auto-select a provider on mount by its ProviderDef id (e.g. "claude-code", "codex", "openrouter"). */
  initialProviderId?: string;
  /** Force the just-connected provider to become the default model even in
   *  embedded mode. Used by the bootstrap "Fix your provider connection" recovery
   *  modal: after the onboarding chat fails on a dead provider, adding a working
   *  one must repoint the (broken) default BEFORE the add-triggered restart --
   *  otherwise the reload just re-runs the dead model. Settings leaves this off so
   *  adding a 2nd provider there doesn't hijack the operator's routing. */
  forceDefaultOnConnect?: boolean;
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

// Result shape of the providers.discover RPC (mirrors the gateway's DiscoverResult).
type DiscoverResult = {
  reachable: boolean;
  status?: number;
  authRequired?: boolean;
  models: string[];
  error?: string;
};

export function ProviderSetupScreen({ recheck, embedded, onSuccess, onSelectedNameChange, initialProviderId, forceDefaultOnConnect }: Props) {
  const gw = useGateway();

  const [phase, setPhase] = useState<Phase>("select");
  const [selected, setSelected] = useState<ProviderDef | null>(null);
  // Surface the current selection's name to an embedding modal for its title.
  useEffect(() => {
    onSelectedNameChange?.(selected?.name ?? null);
  }, [selected, onSelectedNameChange]);
  const [customEnvVar, setCustomEnvVar] = useState("");
  const [apiKey, setApiKey] = useState("");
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

  // Custom provider fields
  const [cpName, setCpName] = useState("");
  const [cpBaseUrl, setCpBaseUrl] = useState("");
  const [cpApiKey, setCpApiKey] = useState("");
  const [cpModelId, setCpModelId] = useState("");
  const [cpApiType, setCpApiType] = useState<"openai" | "ollama">("openai");
  const [cpTestStatus, setCpTestStatus] = useState<"idle" | "testing" | "ok" | "fail">("idle");
  const [cpTestMessage, setCpTestMessage] = useState("");
  const [cpTestRaw, setCpTestRaw] = useState<string | null>(null);
  const [cpTestShowRaw, setCpTestShowRaw] = useState(false);
  // Model ids discovered from the endpoint, surfaced for the operator to confirm
  // before saving (the "discover, then confirm" step). Display-only.
  const [cpDiscovered, setCpDiscovered] = useState<string[] | null>(null);

  const isOther = selected?.id === "__other";
  const envVarName = isOther ? customEnvVar.trim() : selected?.envVar ?? "";
  const canSaveKey =
    (envVarName.length > 0 || !!selected?.providerConfig || !!selected?.connect) &&
    apiKey.trim().length > 0;
  const canSaveToken = tokenValue.trim().length > 0;

  // Auto-select provider on mount when initialProviderId is set.
  const autoSelectedRef = useRef(false);

  const proceedSelect = (provider: ProviderDef) => {
    setSelected(provider);
    setApiKey("");
    setTokenValue("");
    setCallbackUrl("");
    setCustomEnvVar("");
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
    // No pre-screen: the subscription caveat + "can't connect" hint now render
    // inline on the sign-in screen (oauth-flow phase) instead of a gate modal.
    proceedSelect(provider);
  };

  const handleSelectOther = () => {
    setSelected({
      id: "__other",
      name: "Other",
      description: "",
      color: "",
      auth: "api-key",
      envVar: "",
      placeholder: "",
    });
    setApiKey("");
    setCustomEnvVar("");
    setErrorMsg(null);
    setPhase("enter-key");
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

  // Save API key via config.patch (env var injection).
  // When the provider has a providerConfig, write a models.providers entry
  // with the API key, base URL, and fetched model catalogue instead.
  const handleSaveKey = useCallback(async () => {
    if (!canSaveKey) return;
    setPhase("saving");
    setErrorMsg(null);

    try {
      const configRes = await gw.request("config.get", {});
      if (!configRes.ok) {
        throw new Error(configRes.error?.message ?? "Failed to read gateway config");
      }
      const configPayload = configRes.payload as { config?: Record<string, unknown>; hash?: string };
      const baseHash = configPayload.hash;

      // Centralised connection path (providers.connect): key -> auth-profiles +
      // connection -> providers store, in one admin-gated call. The gateway
      // fills base URL / api and picks the discovery mode (curated built-ins =>
      // discovery:false, curated catalogue) from KNOWN_PROVIDERS, so the UI
      // passes only the id + store type. Used by the built-in Z.AI card; the
      // env-var path below stays for the legacy direct-API cards.
      if (selected?.connect) {
        const connectRes = await gw.request("providers.connect", {
          provider: { id: selected.id, type: selected.connect.type },
          apiKey: apiKey.trim(),
        });
        if (!connectRes.ok) {
          throw new Error(connectRes.error?.message ?? "Failed to connect provider");
        }
        // Point the default model at the just-connected provider under the same
        // rule as the env-var path below.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const currentPrimary = (configPayload.config as any)?.agents?.defaults?.model?.primary;
        if (selected.defaultModel && (!currentPrimary || !embedded || forceDefaultOnConnect)) {
          const patchParams: Record<string, unknown> = {
            raw: JSON.stringify({
              agents: { defaults: { model: { primary: selected.defaultModel } } },
            }),
            acknowledged_skills_loaded: true,
          };
          if (baseHash) {
            patchParams.baseHash = baseHash;
          }
          const patchRes = await gw.request("config.patch", patchParams);
          if (!patchRes.ok) {
            throw new Error(patchRes.error?.message ?? "Failed to set default model");
          }
        }
        // Flush so discovery/catalogue rebuilds and models.list exposes the
        // newly connected provider without a restart.
        await gw.request("models.flushCaches", {}).catch(() => {});
        setPhase("restarting");
        return;
      }

      const patch: Record<string, unknown> = {};

      if (selected?.providerConfig) {
        const { baseUrl, api } = selected.providerConfig;
        const providerId = selected.id;

        let models: Array<{ id: string; name: string }> = [];
        if (providerId === "cloud-ollama") {
          // Curated STATIC subset -- no live discovery. Write the hardcoded list;
          // the gateway's inject-curated-models reconciles it to the canonical
          // curated set on the flush below. (No /api/tags call.)
          models = [...CLOUD_OLLAMA_FALLBACK_MODELS];
        } else {
          // Other providers: discover available models via the gateway proxy
          // (avoids CORS).
          try {
            const tagsUrl = api === "ollama" ? `${baseUrl}/api/tags` : `${baseUrl}/v1/models`;
            const listRes = await gw.request("provider.test", { url: tagsUrl, authKey: apiKey.trim() || undefined });
            if (listRes.ok) {
              const listData = (listRes.payload as { data: Record<string, unknown> }).data;
              if (api === "ollama" && Array.isArray(listData.models)) {
                models = (listData.models as Array<{ name: string }>).map((m) => ({ id: m.name, name: m.name }));
              } else if (Array.isArray((listData as { data?: unknown[] }).data)) {
                models = ((listData as { data: Array<{ id: string }> }).data).map((m) => ({ id: m.id, name: m.id }));
              }
            }
          } catch { /* fall through to empty */ }
        }

        patch.models = {
          providers: {
            [providerId]: {
              baseUrl,
              api,
              apiKey: apiKey.trim(),
              models,
            },
          },
        };
      } else {
        patch.env = { vars: { [envVarName]: apiKey.trim() } };
      }

      // Point the default model at the provider the operator just connected.
      // In the onboarding gate (not embedded) we OVERRIDE any existing primary:
      // a default is seeded (anthropic/claude-opus-4-8), so "only if unset" never
      // fires and re-selecting after a dead provider makes no difference -- the
      // system stays pinned to the seeded model. The just-connected provider is
      // the one they want. In embedded/settings mode we only fill an empty
      // default (adding a 2nd provider there must not hijack routing -- the
      // operator uses the Model Routing editor for that).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const currentPrimary = (configPayload.config as any)?.agents?.defaults?.model?.primary;
      if (selected?.defaultModel && (!currentPrimary || !embedded || forceDefaultOnConnect)) {
        patch.agents = { defaults: { model: { primary: selected.defaultModel } } };
      }

      const raw = JSON.stringify(patch);
      // [g1-patch] The gateway refuses config.patch unless the caller sets
      // acknowledged_skills_loaded:true (the config-safety skill router).
      // The setup screen is human-supervised, so we acknowledge on the
      // operator's behalf at every call site.
      const patchParams: Record<string, unknown> = {
        raw,
        acknowledged_skills_loaded: true,
      };
      if (baseHash) {
        patchParams.baseHash = baseHash;
      }

      const patchRes = await gw.request("config.patch", patchParams);
      if (!patchRes.ok) {
        throw new Error(patchRes.error?.message ?? "Failed to update gateway config");
      }

      // Flush model/provider caches so discovery re-runs and models.list
      // exposes the new provider -- no gateway restart. (config.patch already
      // hot-applies + flushes; this is an explicit belt-and-suspenders flush.)
      if (selected?.providerConfig) {
        await gw.request("models.flushCaches", {}).catch(() => {});
      }

      setPhase("restarting");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [gw, envVarName, apiKey, selected, canSaveKey, embedded, forceDefaultOnConnect]);

  // Save custom provider (base URL + API key + model) via config.patch.
  const canSaveCustom = cpName.trim().length > 0 && cpBaseUrl.trim().length > 0;
  const canTestCustom = cpBaseUrl.trim().length > 0;

  const handleTestCustomProvider = useCallback(async () => {
    if (!canTestCustom) return;
    setCpTestStatus("testing");
    setCpTestMessage("");
    setCpTestRaw(null);
    setCpTestShowRaw(false);
    const startMs = Date.now();

    try {
      const isOllama = cpApiType === "ollama";
      const base = stripApiSuffix(cpBaseUrl.trim(), isOllama);
      const key = cpApiKey.trim() || undefined;
      const baseUrl = isOllama ? base : openaiBaseUrl(cpBaseUrl);

      // Discover the live model list via the purpose-built RPC (it resolves the
      // ollama /api/tags vs OpenAI-compatible /models shape and is fail-open).
      // This is the "discover, then confirm" list the operator sees before save.
      const discRes = await gw.request("providers.discover", {
        provider: {
          id: providerIdFromName(cpName) || "custom-provider",
          type: isOllama ? "ollama" : "openai_compat",
          api: isOllama ? "ollama" : "openai-completions",
          baseUrl,
        },
        ...(key ? { apiKey: key } : {}),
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
      const testModelId = availableModels[0];

      // Send a test completion
      const chatUrl = isOllama ? `${base}/api/chat` : `${baseUrl}/chat/completions`;
      const chatBody = isOllama
        ? { model: testModelId, messages: [{ role: "user", content: "Reply with only the word OK." }], stream: false }
        : { model: testModelId, messages: [{ role: "user", content: "Reply with only the word OK." }], max_tokens: 10, stream: false };

      const res = await gw.request("provider.test", { url: chatUrl, authKey: key, body: chatBody });
      if (!res.ok) {
        const e = res.payload as Record<string, unknown> | undefined;
        const r = res.error as Record<string, unknown> | undefined;
        setCpTestRaw(JSON.stringify(res, null, 2));
        throw new Error(String(e?.message ?? r?.message ?? e?.error ?? r?.error ?? "Failed"));
      }

      const data = (res.payload as { data: Record<string, unknown> }).data;
      const latencyMs = Date.now() - startMs;
      const reply = isOllama
        ? (data.message as { content?: string })?.content?.trim() ?? "(empty)"
        : (data.choices as Array<{ message?: { content?: string } }> | undefined)?.[0]?.message?.content?.trim() ?? "(empty)";

      setCpTestStatus("ok");
      setCpTestMessage(`${testModelId}: "${reply}" · ${latencyMs}ms`);
    } catch (err) {
      setCpTestStatus("fail");
      setCpTestMessage(err instanceof Error ? err.message : String(err));
    }
  }, [gw, cpName, cpBaseUrl, cpApiKey, cpApiType, canTestCustom]);

  const handleSaveCustomProvider = useCallback(async () => {
    if (!canSaveCustom) return;
    setPhase("saving");
    setErrorMsg(null);

    try {
      const configRes = await gw.request("config.get", {});
      if (!configRes.ok) throw new Error(configRes.error?.message ?? "Failed to read gateway config");
      const configPayload = configRes.payload as { config?: Record<string, unknown>; hash?: string };
      const baseHash = configPayload.hash;

      const providerId = providerIdFromName(cpName);
      const isOllama = cpApiType === "ollama";
      const base = stripApiSuffix(cpBaseUrl.trim(), isOllama);
      const enteredKey = cpApiKey.trim();
      // EasyClaw's openai-completions adapter rejects an empty apiKey even when
      // the upstream (vLLM, LM Studio, mlx-vlm, etc.) doesn't validate it. Default
      // to a non-empty placeholder so local servers work without an explicit key.
      const storedApiKey = isOllama ? enteredKey : (enteredKey || `${providerId}-local`);
      const key = enteredKey || undefined;
      const api = isOllama ? "ollama" : "openai-completions";
      const baseUrl = isOllama ? base : openaiBaseUrl(cpBaseUrl);

      // Discover the live model list (fail-open). Used only to seed the default
      // model -- the connection stores discovery:true, so the live list comes
      // from the discovery cache, never a frozen list pinned into config.
      const discRes = await gw.request("providers.discover", {
        provider: { id: providerId || "custom-provider", type: isOllama ? "ollama" : "openai_compat", api, baseUrl },
        ...(key ? { apiKey: key } : {}),
      });
      const discoveredIds = discRes.ok
        ? ((discRes.payload as { result?: DiscoverResult }).result?.models ?? [])
        : [];

      // 1) Durable CONNECTION in the gateway-owned providers store. discovery:true
      //    keeps the model list live; the store record is what survives the
      //    credential scrub and drives the v2 UI + ordering. Connection only --
      //    the store rejects credentials, so no key goes here.
      const setRes = await gw.request("providers.set", {
        provider: { id: providerId, type: isOllama ? "ollama" : "openai_compat", baseUrl, api, enabled: true, discovery: true },
      });
      if (!setRes.ok) throw new Error(setRes.error?.message ?? "Failed to save provider connection");

      // 2) Inline key for IMMEDIATE dispatch with no restart. Dispatch resolves a
      //    custom provider's key auth-profiles -> env -> inline config, so the
      //    inline key works straight away; the boot credential-migration then
      //    relocates it into auth-profiles and the scrub removes this config
      //    entry, after which the store overlay supplies the connection. models:[]
      //    -- discovery owns the list. (Config wins over the overlay until the
      //    scrub, so this entry must carry baseUrl/api too, not just the key.)
      const patch: Record<string, unknown> = {
        models: { providers: { [providerId]: { apiKey: storedApiKey, baseUrl, api, models: [] } } },
      };

      // Point the default at this provider in the gate (override the seeded
      // primary); only-if-unset in embedded/settings. See handleSaveKey above
      // for the rationale.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const currentPrimary = (configPayload.config as any)?.agents?.defaults?.model?.primary;
      if (discoveredIds.length > 0 && (!currentPrimary || !embedded || forceDefaultOnConnect)) {
        patch.agents = { defaults: { model: { primary: `${providerId}/${discoveredIds[0]}` } } };
      }

      const raw = JSON.stringify(patch);
      // [g1-patch] see comment in handleSaveKey above.
      const patchParams: Record<string, unknown> = {
        raw,
        acknowledged_skills_loaded: true,
      };
      if (baseHash) patchParams.baseHash = baseHash;

      const patchRes = await gw.request("config.patch", patchParams);
      if (!patchRes.ok) throw new Error(patchRes.error?.message ?? "Failed to update gateway config");

      // Flush model/provider caches so discovery re-runs for the custom
      // provider -- no gateway restart.
      await gw.request("models.flushCaches", {}).catch(() => {});

      setPhase("restarting");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [gw, cpName, cpBaseUrl, cpApiKey, cpApiType, canSaveCustom, embedded, forceDefaultOnConnect]);

  // Save token via onboard.auth.token RPC (writes to auth-profiles.json).
  const handleSaveToken = useCallback(async () => {
    if (!canSaveToken || !selected?.tokenProvider) return;
    setPhase("saving");
    setErrorMsg(null);

    try {
      const res = await gw.request("onboard.auth.token", {
        provider: selected.tokenProvider,
        token: tokenValue.trim(),
        // In the first-run gate, make this the default model even if a primary
        // is already seeded -- so re-selecting after a dead provider takes
        // effect. Off in embedded/settings (don't hijack routing), EXCEPT the
        // bootstrap recovery modal which sets forceDefaultOnConnect.
        forceDefaultModel: !embedded || !!forceDefaultOnConnect,
      });

      if (!res.ok) {
        throw new Error(res.error?.message ?? "Failed to save auth token");
      }

      // Gateway restarts via SIGUSR1 after writing the profile.
      setPhase("restarting");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [gw, selected, tokenValue, canSaveToken, embedded, forceDefaultOnConnect]);

  // Start browser OAuth flow (ChatGPT / Anthropic).
  const startOAuthFlow = useCallback(async (provider: ProviderDef) => {
    setPhase("saving");
    setErrorMsg(null);
    try {
      const res = await gw.request("onboard.oauth.start", {
        provider: provider.oauthProvider,
      });
      if (!res.ok) {
        throw new Error(res.error?.message ?? "Failed to start OAuth flow");
      }
      const payload = res.payload as { authUrl?: string; sessionId?: string; flowType?: string };
      if (!payload.authUrl || !payload.sessionId) {
        throw new Error("Invalid response from OAuth start");
      }
      setOauthAuthUrl(payload.authUrl);
      setOauthSessionId(payload.sessionId);
      setOauthFlowType((payload.flowType as "redirect" | "code") ?? "redirect");
      setPhase("oauth-flow");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [gw]);

  // Auto-select on mount when initialProviderId is provided.
  useEffect(() => {
    if (!initialProviderId || autoSelectedRef.current) return;
    const match = ALL_PROVIDER_DEFS.find((p) => p.id === initialProviderId);
    if (match) {
      autoSelectedRef.current = true;
      handleSelect(match);
    }
  }, [initialProviderId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Complete browser OAuth flow by sending the callback URL to the plugin.
  const handleOAuthComplete = useCallback(async (urlOverride?: string) => {
    const url = (urlOverride ?? callbackUrl).trim();
    if (!oauthSessionId || !url) return;
    setPhase("saving");
    setErrorMsg(null);
    try {
      const res = await gw.request("onboard.oauth.callback", {
        sessionId: oauthSessionId,
        callbackUrl: url,
        // First-run gate: make the just-connected provider the default model
        // even if a primary is seeded. Off in embedded/settings, EXCEPT the
        // bootstrap recovery modal (forceDefaultOnConnect).
        forceDefaultModel: !embedded || !!forceDefaultOnConnect,
      });
      if (!res.ok) {
        throw new Error(res.error?.message ?? "OAuth callback failed");
      }
      setPhase("restarting");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [gw, oauthSessionId, callbackUrl, embedded, forceDefaultOnConnect]);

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
      onSuccess?.();
      recheck();
      restartingRef.current = false;
    }, 1500);
  }

  // Full-screen mode: while in "restarting" phase and connected, poll
  // recheck() until credentials appear.  The gateway may need several seconds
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

  // Force the SHARED connected-models store (chat composer + settings pickers) to
  // refetch once a provider has just been added, so its models appear WITHOUT a
  // page reload. Every save path funnels to "restarting"; the hot store paths
  // (providers.connect / providers.set) emit no config.changed and don't reconnect,
  // so the picker's usual refresh triggers never fire for them. Gated on connected
  // and keyed on gwStatus, so for restart/OAuth paths it (re)fires after reconnect
  // too. Two passes: one once the gateway has settled, a follow-up to catch
  // discovery=true providers whose live model list lands a beat after the connect.
  useEffect(() => {
    if (phase !== "restarting" || gwStatus !== "connected") return;
    const t1 = setTimeout(() => refreshConnectedModels(gw), 600);
    const t2 = setTimeout(() => refreshConnectedModels(gw), 2500);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [phase, gwStatus, gw]);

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
                <ProviderCard key={p.id} provider={p} onClick={() => handleSelect(p)} />
              ))}
              <div className="py-2"><div className="border-t border-border" /></div>
              {PROVIDERS_OTHER.map((p) => (
                <ProviderCard key={p.id} provider={p} onClick={() => handleSelect(p)} />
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
                <ProviderCard key={p.id} provider={p} onClick={() => handleSelect(p)} />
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

              <div className="flex gap-3">
                <button
                  onClick={handleBack}
                  className="px-4 h-11 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
                >
                  Back
                </button>
                <button
                  onClick={() => void handleSaveToken()}
                  disabled={!canSaveToken}
                  className="flex-1 h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 disabled:opacity-40 transition-opacity"
                >
                  Save and connect
                </button>
              </div>
            </div>
          )}

          {/* Phase: browser OAuth flow (ChatGPT / Anthropic) */}
          {phase === "oauth-flow" && selected && oauthAuthUrl && (
            <div className="space-y-4">
              {/* Merged from the old pre-sign-in gate modal: the subscription
                  caveat (grey) and the "can't connect" hint (red/bold) now render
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
                <p className="text-sm font-semibold text-destructive leading-relaxed">
                  {selected.connectHint}
                </p>
              )}

              {oauthFlowType === "redirect" ? (
                <button
                  onClick={() => {
                    setShowRedirectWarning(true);
                    setRedirectWarningPhase("words");
                    setVisibleWords(0);
                    const words = ["When", "it", "FAILS,", "copy", "the", "URL"];
                    words.forEach((_, i) => {
                      setTimeout(() => setVisibleWords(i + 1), (i + 1) * 200);
                    });
                    // After all words shown + 1s pause, show buttons
                    setTimeout(() => setRedirectWarningPhase("buttons"), words.length * 200 + 1000);
                  }}
                  className="flex items-center justify-center gap-2 w-full h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
                >
                  {`Sign in with ${oauthProviderName}`}
                  <ExternalLink className="w-4 h-4" />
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

              {/* Redirect warning modal */}
              {showRedirectWarning && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
                  <div className="bg-card border border-border rounded-xl p-6 max-w-sm mx-4 space-y-4 shadow-lg">

                    {/* Phase 1: Animated words */}
                    {redirectWarningPhase === "words" && (() => {
                      const words = ["When", "it", "FAILS,", "copy", "the", "URL"];
                      return (
                        <p className="text-lg font-semibold text-foreground text-center py-8">
                          {words.map((word, i) => (
                            <span
                              key={i}
                              className="transition-opacity duration-200"
                              style={{ opacity: i < visibleWords ? 1 : 0 }}
                            >
                              {word}{" "}
                            </span>
                          ))}
                        </p>
                      );
                    })()}

                    {/* Phase 2: Two buttons */}
                    {redirectWarningPhase === "buttons" && (
                      <div className="space-y-4 py-4">
                        <p className="text-lg font-semibold text-foreground text-center">
                          When it FAILS, copy the URL
                        </p>
                        <div className="flex flex-col gap-3">
                          <button
                            onClick={() => {
                              setShowRedirectWarning(false);
                              setRedirectWarningPhase(null);
                              setVisibleWords(0);
                              window.open(oauthAuthUrl!, "_blank", "noopener,noreferrer");
                            }}
                            className="w-full h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
                          >
                            I won't freak out
                          </button>
                          <button
                            onClick={() => setRedirectWarningPhase("explain")}
                            className="w-full h-11 rounded-lg text-sm font-medium border border-border text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                          >
                            I don't understand
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Phase 3: Explanation */}
                    {redirectWarningPhase === "explain" && (
                      <div className="space-y-4">
                        <h3 className="text-sm font-semibold text-foreground">Here's what will happen</h3>
                        <div className="space-y-3 text-sm text-muted-foreground">
                          <p>You'll sign in to {oauthProviderName} in a new browser tab. That part is normal.</p>
                          <p>After you sign in, {oauthProviderName} will redirect your browser to a page that <strong className="text-foreground">won't load</strong>. It will look broken -- a connection error, a blank page, something like that.</p>
                          <p><strong className="text-foreground">This is expected.</strong> The page doesn't need to load.</p>
                          <p>What you need is the <strong className="text-foreground">URL in your address bar</strong>. It will look something like:</p>
                          <code className="block text-xs bg-muted px-3 py-2 rounded-lg break-all">
                            http://localhost:1455/auth/callback?code=...&state=...
                          </code>
                          <p>Copy that entire URL and paste it back here.</p>
                        </div>
                        <div className="flex gap-3">
                          <button
                            onClick={() => {
                              setShowRedirectWarning(false);
                              setRedirectWarningPhase(null);
                              setVisibleWords(0);
                              window.open(oauthAuthUrl!, "_blank", "noopener,noreferrer");
                            }}
                            className="flex-1 h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
                          >
                            Got it, sign in
                          </button>
                          <button
                            onClick={() => {
                              setShowRedirectWarning(false);
                              setRedirectWarningPhase(null);
                              setVisibleWords(0);
                              handleBack();
                            }}
                            className="flex-1 h-11 rounded-lg text-sm font-medium border border-border text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                  </div>
                </div>
              )}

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
                  disabled={!callbackUrl.trim()}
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
                {selected.name} requires an interactive sign-in on the gateway host.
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
              {isOther && (
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">
                    Environment variable name
                  </label>
                  <input
                    type="text"
                    value={customEnvVar}
                    onChange={(e) => setCustomEnvVar(e.target.value)}
                    placeholder="PROVIDER_API_KEY"
                    autoFocus
                    className={inputCls + " font-mono"}
                  />
                </div>
              )}

              {selected.apiKeyWarning && (
                <div className="flex gap-2.5 rounded-lg border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] px-3.5 py-3">
                  <AlertTriangle className="w-4 h-4 text-[hsl(var(--status-warn))] shrink-0 mt-0.5" />
                  <p className="text-xs text-amber-900 dark:text-amber-200/80 leading-relaxed">
                    {selected.apiKeyWarning}
                  </p>
                </div>
              )}

              {selected.apiKeyHelp && (
                <p className="text-sm text-muted-foreground leading-relaxed">
                  <a
                    href={selected.apiKeyHelp.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
                  >
                    {selected.apiKeyHelp.linkText}
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                  {selected.apiKeyHelp.hint && <>{" "}{selected.apiKeyHelp.hint}</>}
                </p>
              )}

              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">
                  {isOther ? "API key" : envVarName}
                </label>
                <div className="relative">
                  <input
                    type={showKey ? "text" : "password"}
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={selected.placeholder || "Paste your API key"}
                    autoFocus={!isOther}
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
                  Stored in the gateway config as an environment variable. Will not override
                  existing env vars or .env files.
                </p>
              </div>

              <div className="flex gap-3">
                <button
                  onClick={selected.id && API_KEY_PROVIDERS.some((p) => p.id === selected.id) || isOther ? handleBackToMore : handleBack}
                  className="px-4 h-11 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
                >
                  Back
                </button>
                <button
                  onClick={() => void handleSaveKey()}
                  disabled={!canSaveKey}
                  className="flex-1 h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 disabled:opacity-40 transition-opacity"
                >
                  Save provider
                </button>
              </div>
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
                  onChange={(e) => setCpName(e.target.value)}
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
                    onClick={() => { setCpApiType("openai"); setCpTestStatus("idle"); setCpTestMessage(""); setCpDiscovered(null); }}
                    className={`flex-1 px-3 py-1.5 rounded-xl text-xs font-medium transition-colors ${
                      cpApiType === "openai" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    OpenAI-compatible
                  </button>
                  <button
                    type="button"
                    onClick={() => { setCpApiType("ollama"); setCpTestStatus("idle"); setCpTestMessage(""); setCpDiscovered(null); }}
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
                    onChange={(e) => setCpApiKey(e.target.value)}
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
                <button
                  type="button"
                  onClick={() => void handleTestCustomProvider()}
                  disabled={!canTestCustom || cpTestStatus === "testing"}
                  className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors disabled:opacity-40"
                >
                  {cpTestStatus === "testing" ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : cpTestStatus === "ok" ? (
                    <Check className="w-3.5 h-3.5 text-green-500" />
                  ) : cpTestStatus === "fail" ? (
                    <X className="w-3.5 h-3.5 text-destructive" />
                  ) : (
                    <Zap className="w-3.5 h-3.5" />
                  )}
                  Test connection
                </button>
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

              <div className="flex gap-3">
                <button
                  onClick={handleBackToMore}
                  className="px-4 h-11 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
                >
                  Back
                </button>
                <button
                  onClick={() => void handleSaveCustomProvider()}
                  disabled={!canSaveCustom}
                  className="flex-1 h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 disabled:opacity-40 transition-opacity"
                >
                  Save provider
                </button>
              </div>
            </div>
          )}

          {/* Phase: saving */}
          {phase === "saving" && (
            <div className="flex flex-col items-center gap-3 py-4">
              <Loader2 className="w-5 h-5 animate-spin text-primary" />
              <p className="text-sm text-muted-foreground">Updating gateway config&hellip;</p>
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
              <div className="bg-destructive/10 text-destructive rounded-lg px-4 py-3 text-sm">
                {errorMsg ?? "An unknown error occurred."}
              </div>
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
                  Try again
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
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <div className="w-full max-w-lg">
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
              {selected ? `Add ${selected.name}` : "Add a provider"}
            </h2>
            <p className="text-sm text-muted-foreground mt-1">
              Your gateway needs an LLM provider to power agents.
            </p>
          </div>

          {phaseContent}
        </div>
      </div>
    </div>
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
        Subscription services like Claude Code, ChatGPT and xAI are subsidised by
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
  onClick,
}: {
  provider: Pick<ProviderDef, "id" | "name" | "description" | "color">;
  icon?: React.ReactNode;
  onClick: () => void;
}) {
  const initials = provider.name.slice(0, 2).toUpperCase();

  return (
    <button
      onClick={onClick}
      className="w-full flex items-center justify-between gap-3 rounded-lg border border-border px-4 py-3 text-left hover:bg-accent transition-colors"
    >
      <div className="flex items-center gap-3 min-w-0">
        <ProviderLogo
          providerId={provider.id}
          name={provider.name}
          className="w-9 h-9"
          fallbackClassName={provider.color}
          fallback={icon ?? initials}
        />
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">{provider.name}</div>
          <div className="text-xs text-muted-foreground truncate">{provider.description}</div>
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
