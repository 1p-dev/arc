import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent/core/model-registry";
import type { Command } from "commander";
import type { StoredProviderAccount } from "../agents/auth-profiles/accounts.js";
import type {
  ApiKeyCredential,
  AuthProfileCredential,
  MachineSignInCredential,
  ResolvedOAuthCredential,
  AuthProfileStore,
} from "../agents/auth-profiles/types.js";
import type { CliProvisionResult } from "../agents/cli-credentials.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.js";
import type { ProviderCapabilities } from "../agents/provider-capabilities.js";
import type { ProviderAccountTest } from "../agents/providers/account-test/contract.js";
import type {
  EnrichedRouterModel,
  ProviderAssignRouterAccountPrefixesContext,
  ProviderDescribeUpstreamsContext,
  ProviderEnrichDiscoveredModelsContext,
  ProviderProbeRouterCapabilitiesContext,
  ProviderReadRouterManagementContext,
  ProviderRouterWireBaseUrlsFn,
  RouterAccountNamingWrite,
  RouterAccountRoute,
  RouterCapabilityReport,
  RouterManagementRead,
  RouterUpstream,
} from "../agents/providers/router-provider.types.js";
import type { SessionOwnerAuthoritySource } from "../agents/session-owner-authority.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OperatorDeviceTurn } from "../agents/tools/policy/operator-devices.js";
import type { ToolVisibilityTurnInputs } from "../agents/tools/policy/turn-allow-list.js";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import type { AgentUseProviderFacts } from "../canon/agent-use.js";
import type { HarnessCapabilities, HarnessDefinition } from "../canon/harnesses/index.js";
import type { MachineSignInStatus } from "../canon/machine-sign-in.js";
import type { ChannelId, ChannelPlugin, ChannelStructuredComponents } from "../channels/plugins/types.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelProviderConfig } from "../config/types.js";
import type { ModelsJsonProviderConfig } from "../config/types.models.js";
import type { GatewayRequestHandler } from "../gateway/server-methods/types.js";
import type { InternalHookHandler } from "../hooks/internal-hooks.js";
import type { HookEntry } from "../hooks/types.js";
import type { ImageGenerationProvider } from "../image-generation/types.js";
import type { ProviderLimitResetSupport } from "../infra/provider-usage.limit-reset-support.js";
import type { ProviderUsageSnapshot } from "../infra/provider-usage.types.js";
import type { MediaUnderstandingProvider } from "../media-understanding/types.js";
import type { RuntimeEnv } from "../runtime.js";
import type { RuntimeWebSearchMetadata } from "../secrets/runtime-web-tools.types.js";
import type { HarnessTurnUsage } from "../sessions/harness-turn-usage.js";
import type { SystemEntryType } from "../sessions/system-entry.js";
import type { TeamChatCausalChain, TeamChatRunContext } from "../sessions/team-chat.js";
import type {
  SpeechProviderConfiguredContext,
  SpeechListVoicesRequest,
  SpeechProviderId,
  SpeechSynthesisRequest,
  SpeechSynthesisResult,
  SpeechTelephonySynthesisRequest,
  SpeechTelephonySynthesisResult,
  SpeechVoiceOption,
} from "../tts/provider-types.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import type { SecretInputMode } from "./provider-auth-types.js";
import type { createVpsAwareOAuthHandlers } from "./provider-oauth-flow.js";
import type { PluginRuntime } from "./runtime/types.js";

export type { PluginRuntime } from "./runtime/types.js";
export type { AnyAgentTool } from "../agents/tools/common.js";

export type ProviderAuthOptionBag = {
  token?: string;
  tokenProvider?: string;
  secretInputMode?: SecretInputMode;
  [key: string]: unknown;
};

/** Logger passed into plugin registration, services, and CLI surfaces. */
export type PluginLogger = {
  debug?: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

export type PluginConfigUiHint = {
  label?: string;
  help?: string;
  tags?: string[];
  advanced?: boolean;
  sensitive?: boolean;
  placeholder?: string;
};

export type PluginKind = "memory" | "context-engine";

export type PluginConfigValidation = { ok: true; value?: unknown } | { ok: false; errors: string[] };

/**
 * Config schema contract accepted by plugin manifests and runtime registration.
 *
 * Plugins can provide a Zod-like parser, a lightweight `validate(...)`
 * function, or both. `uiHints` and `jsonSchema` are optional extras for docs,
 * forms, and config UIs.
 */
export type PlayerOnePluginConfigSchema = {
  safeParse?: (value: unknown) => {
    success: boolean;
    data?: unknown;
    error?: {
      issues?: Array<{ path: Array<string | number>; message: string }>;
    };
  };
  parse?: (value: unknown) => unknown;
  validate?: (value: unknown) => PluginConfigValidation;
  uiHints?: Record<string, PluginConfigUiHint>;
  jsonSchema?: Record<string, unknown>;
};

/** Trusted execution context passed to plugin-owned agent tool factories. */
export type PlayerOnePluginToolContext = {
  config?: PlayerOneConfig;
  workspaceDir?: string;
  agentDir?: string;
  agentId?: string;
  sessionKey?: string;
  /** Provider serving the current model attempt. */
  modelProvider?: string;
  /** Model serving the current attempt. */
  modelId?: string;
  /** The provider account (auth profile id) serving the current attempt, when the runner chose one. */
  authProfileId?: string;
  /** Ephemeral session UUID, regenerated when the chat is reset. Use for per-conversation isolation. */
  sessionId?: string;
  /** The run this tool set serves: one turn, the same across its attempts. Use for per-turn state. */
  runId?: string;
  /** Trusted causal context for team-chat tools in this run. */
  teamChatChain?: TeamChatCausalChain;
  /** Private callback context for same-session internal continuations. */
  teamChat?: TeamChatRunContext;
  messageChannel?: string;
  agentAccountId?: string;
  messageTo?: string;
  messageThreadId?: string | number;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  /** Trusted sender id from inbound context (runtime-provided, not tool args). */
  requesterSenderId?: string;
  /** Whether the trusted sender is an owner. */
  senderIsOwner?: boolean;
  /** Which arm of the owner-authority resolver made this an owner turn. */
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  /** True strictly when this exact turn was started by the primary operator's own user message. */
  primaryOperatorTurn?: boolean;
  /** Inbound provenance kind for this turn (`external_user`, `internal_system`, `inter_session`, `remote_peer`). */
  inputProvenanceKind?: string;
  /** True when this turn belongs to a telephony phone call. */
  telephonyTurn?: boolean;
  /** The run's facts for whether it may reach the operator's paired devices (`agents/tools/policy/operator-devices.ts`). */
  operatorDeviceTurn?: OperatorDeviceTurn;
  sandboxed?: boolean;
};

export type PlayerOnePluginToolFactory = (
  ctx: PlayerOnePluginToolContext,
) => AnyAgentTool | AnyAgentTool[] | null | undefined;

export type PlayerOnePluginToolOptions = {
  name?: string;
  names?: string[];
  optional?: boolean;
};

export type PlayerOnePluginHookOptions = {
  entry?: HookEntry;
  name?: string;
  description?: string;
  register?: boolean;
};

export type ProviderAuthKind = "oauth" | "api_key" | "token" | "device_code" | "custom";

/** Standard result payload returned by provider auth methods. */
export type ProviderAuthResult = {
  profiles: Array<{ profileId: string; credential: AuthProfileCredential }>;
  /**
   * Optional config patch to merge after credentials are written.
   *
   * Use this for provider-owned onboarding defaults such as
   * `models.providers.<id>` entries, default aliases, or agent model helpers.
   * The caller still persists auth-profile bindings separately.
   */
  configPatch?: Partial<PlayerOneConfig>;
  defaultModel?: string;
  notes?: string[];
};

/** Interactive auth context passed to provider login/setup methods. */
export type ProviderAuthContext = {
  config: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  /**
   * Optional onboarding CLI options that triggered this auth flow.
   *
   * Present for setup/configure/auth-choice flows so provider methods can
   * honor preseeded flags like `--openai-api-key` or generic
   * `--token/--token-provider` pairs. Direct `models auth login` usually
   * leaves this undefined.
   */
  opts?: ProviderAuthOptionBag;
  /**
   * Onboarding secret persistence preference.
   *
   * Interactive wizard flows set this when the caller explicitly requested
   * plaintext or env/file/exec ref storage. Ad-hoc `models auth login` flows
   * usually leave it undefined.
   */
  secretInputMode?: SecretInputMode;
  /**
   * Whether the provider auth flow should offer the onboarding secret-storage
   * mode picker when `secretInputMode` is unset.
   *
   * This is true for onboarding/configure flows and false for direct
   * `models auth` commands, which should keep a tighter, provider-owned prompt
   * surface.
   */
  allowSecretRefPrompt?: boolean;
  isRemote: boolean;
  openUrl: (url: string) => Promise<void>;
  oauth: {
    createVpsAwareHandlers: typeof createVpsAwareOAuthHandlers;
  };
};

export type ProviderNonInteractiveApiKeyResult = {
  key: string;
  source: "profile" | "env" | "flag";
  envVarName?: string;
};

export type ProviderResolveNonInteractiveApiKeyParams = {
  provider: string;
  flagValue?: string;
  flagName: `--${string}`;
  envVar: string;
  envVarName?: string;
  allowProfile?: boolean;
  required?: boolean;
};

export type ProviderNonInteractiveApiKeyCredentialParams = {
  provider: string;
  resolved: ProviderNonInteractiveApiKeyResult;
  email?: string;
  metadata?: Record<string, string>;
};

export type ProviderAuthMethodNonInteractiveContext = {
  authChoice: string;
  config: PlayerOneConfig;
  baseConfig: PlayerOneConfig;
  opts: ProviderAuthOptionBag;
  runtime: RuntimeEnv;
  agentDir?: string;
  workspaceDir?: string;
  resolveApiKey: (
    params: ProviderResolveNonInteractiveApiKeyParams,
  ) => Promise<ProviderNonInteractiveApiKeyResult | null>;
  toApiKeyCredential: (params: ProviderNonInteractiveApiKeyCredentialParams) => ApiKeyCredential | null;
};

export type ProviderAuthMethod = {
  id: string;
  label: string;
  hint?: string;
  kind: ProviderAuthKind;
  /**
   * Optional wizard/onboarding metadata for this specific auth method.
   *
   * Use this when one provider exposes multiple setup entries (for example API
   * key + OAuth, or region-specific login flows). Player One uses this to expose
   * method-specific auth choices while keeping the provider id stable.
   */
  wizard?: ProviderPluginWizardSetup;
  run: (ctx: ProviderAuthContext) => Promise<ProviderAuthResult>;
  runNonInteractive?: (ctx: ProviderAuthMethodNonInteractiveContext) => Promise<PlayerOneConfig | null>;
};

export type ProviderCatalogOrder = "simple" | "profile" | "paired" | "late";

export type ProviderCatalogContext = {
  config: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  resolveProviderApiKey: (providerId?: string) => {
    apiKey: string | undefined;
    discoveryApiKey?: string;
  };
  resolveProviderAuth: (
    providerId?: string,
    options?: {
      oauthMarker?: string;
    },
  ) => {
    apiKey: string | undefined;
    discoveryApiKey?: string;
    mode: "api_key" | "oauth" | "token" | "none";
    source: "env" | "profile" | "none";
    profileId?: string;
  };
};

/** Catalog entries go to models.json, which carries a provider's registration marker. */
export type ProviderCatalogResult =
  | { provider: ModelsJsonProviderConfig }
  | { providers: Record<string, ModelsJsonProviderConfig> }
  | null
  | undefined;

export type ProviderPluginCatalog = {
  order?: ProviderCatalogOrder;
  run: (ctx: ProviderCatalogContext) => Promise<ProviderCatalogResult>;
};

/**
 * Fully-resolved runtime model shape used by the embedded runner.
 *
 * Catalog hooks publish config-time `models.providers` entries.
 * Runtime hooks below operate on the final `pi-ai` model object after
 * discovery/override merging, just before inference runs.
 */
export type ProviderRuntimeModel = Model<Api>;

export type ProviderRuntimeProviderConfig = {
  baseUrl?: string;
  api?: ModelProviderConfig["api"];
  models?: ModelProviderConfig["models"];
  headers?: unknown;
};

/**
 * Sync hook for provider-owned model ids that are not present in the local
 * registry/catalog yet.
 *
 * Use this for pass-through providers or provider-specific forward-compat
 * behavior. The hook should be cheap and side-effect free; async refreshes
 * belong in `prepareDynamicModel`.
 */
export type ProviderResolveDynamicModelContext = {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  provider: string;
  modelId: string;
  modelRegistry: ModelRegistry;
  providerConfig?: ProviderRuntimeProviderConfig;
};

/**
 * Optional async warm-up for dynamic model resolution.
 *
 * Called only from async model resolution paths, before retrying
 * `resolveDynamicModel`. This is the place to refresh caches or fetch provider
 * metadata over the network.
 */
export type ProviderPrepareDynamicModelContext = ProviderResolveDynamicModelContext;

/**
 * Last-chance rewrite hook for provider-owned transport normalization.
 *
 * Runs after Player One resolves an explicit/discovered/dynamic model and before
 * the embedded runner uses it. Typical uses: swap API ids, fix base URLs, or
 * patch provider-specific compat bits.
 */
export type ProviderNormalizeResolvedModelContext = {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  provider: string;
  modelId: string;
  model: ProviderRuntimeModel;
};

/**
 * Runtime auth input for providers that need an extra exchange step before
 * inference. The incoming `apiKey` is the raw credential resolved from auth
 * profiles/env/config. The returned value should be the actual token/key to use
 * for the request.
 */
export type ProviderPrepareRuntimeAuthContext = {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  modelId: string;
  model: ProviderRuntimeModel;
  apiKey: string;
  authMode: string;
  profileId?: string;
};

/**
 * Result of `prepareRuntimeAuth`.
 *
 * `apiKey` is required and becomes the runtime credential stored in auth
 * storage. `baseUrl` is optional and lets providers like GitHub Copilot swap to
 * an entitlement-specific endpoint at request time. `expiresAt` enables generic
 * background refresh in long-running turns.
 */
export type ProviderPreparedRuntimeAuth = {
  apiKey: string;
  baseUrl?: string;
  expiresAt?: number;
};

/**
 * Usage/billing auth input for providers that expose quota/usage endpoints.
 *
 * This hook is intentionally separate from `prepareRuntimeAuth`: usage
 * snapshots often need a different credential source than live inference
 * requests, and they run outside the embedded runner.
 *
 * The helper methods cover the common Player One auth resolution paths:
 *
 * - `resolveApiKeyFromConfigAndStore`: env/config/plain token/api_key profiles
 * - `resolveOAuthToken`: oauth/token profiles resolved through the auth store
 *
 * Plugins can still do extra provider-specific work on top (for example parse a
 * token blob, read a legacy credential file, or pick between aliases).
 */
export type ProviderResolveUsageAuthContext = {
  config: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  /** The provider's usage key from its connection (its stored account); never the environment or the config. */
  resolveApiKeyFromConfigAndStore: (params?: { providerIds?: string[] }) => string | undefined;
  /**
   * Resolve the provider's usage key from its stored account, including
   * Vault-backed secret refs. Prefer this over `resolveApiKeyFromConfigAndStore`
   * when stored keys may be Vault-managed.
   */
  resolveApiKey?: (params?: { providerIds?: string[] }) => Promise<string | undefined>;
  resolveOAuthToken: () => Promise<ProviderResolvedUsageAuth | null>;
};

export type ProviderUsageAuthMode = "oauth-accounts" | "api-key" | "router-management";

/**
 * Static usage-meter metadata declared on both the plugin manifest
 * (`providerUsage`) and the provider registration (`usage`) so core can decide
 * how to enumerate usage auth and cooldown meters without cold-loading plugins.
 */
export type ProviderUsageMetadata = {
  /**
   * How usage credentials are collected for this provider:
   * - `"oauth-accounts"`: per-account OAuth/token fan-out (one chip per connected sign-in profile).
   * - `"api-key"`: single-account API-key/token read via `resolveUsageAuth` (skipped when no profile is stored).
   * - `"router-management"`: a router whose usage only its management API reports (CLIProxyAPI). Core reads the
   *   management key the router panel linked on the provider's row (never the chat client key), and hands it, with
   *   the row's own root, only to the bundled owner's `fetchUsageSnapshot`. `resolveUsageAuth` is never called, an
   *   operator attachment's usage hooks are never composed, and a non-bundled manifest declaring it is ignored.
   */
  authMode: ProviderUsageAuthMode;
  /**
   * Whether cooldown confirmation reads this provider's usage snapshot as a rate-limit meter.
   * Defaults to true; set false for balance-only providers (for example `moonshot`).
   */
  cooldownMeter?: boolean;
  /**
   * When true, API-key profiles for this provider have no cooldown usage meter and take the
   * generic burst path (for example `xai`, where API keys and sign-ins share one provider id).
   */
  signInOnlyMeter?: boolean;
  /**
   * Snapshot usage kind stamped by core on every snapshot for this provider (including synthetic
   * timeout, thrown-read, unsupported-provider and orchestrator placeholder snapshots) and projected
   * on `onboard.status` rows so the UI keeps a placeholder tile before `usage.status` answers.
   */
  usageKind?: "cpa-key-billing";
};

/**
 * Result of `resolveUsageAuth`.
 *
 * `token` is the credential used for provider usage/billing endpoints.
 * `accountId` is optional provider-specific metadata used by some usage APIs.
 */
export type ProviderResolvedUsageAuth = {
  token: string;
  accountId?: string;
};

/**
 * Usage/quota snapshot input for providers that own their usage endpoint
 * fetch/parsing behavior.
 *
 * This hook runs after `resolveUsageAuth` succeeds. Core still owns summary
 * fan-out, timeout wrapping, filtering, and formatting; the provider plugin
 * owns the provider-specific HTTP request + response normalization.
 */
export type ProviderFetchUsageSnapshotContext = {
  config: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  token: string;
  accountId?: string;
  /**
   * `"router-management"` usage only: the router root (`https://host[/prefix]`) of the provider row the management
   * key in `token` was linked on. The key may be sent to this origin only.
   */
  routerRoot?: string;
  /**
   * `"router-management"` usage only: until when core holds the management key after the router refused it (epoch ms),
   * or undefined. While it holds, `fetchFn` answers the router's last refusal without sending the key.
   */
  routerManagementHeldUntil?: () => number | undefined;
  /**
   * `"router-management"` per-account usage only: one derived sign-in account behind the router (`cliproxy:aN`), read
   * on its own profile schedule through the router's `requests/api-call` with the router's management key.
   */
  routerAccount?: {
    ref: string;
    type: "claude" | "codex" | "antigravity" | "kimi" | "xai";
    prefix: string;
    plan?: string;
  };
  /** Optional clock override for deterministic tests and orchestrated time-aligned reads. */
  now?: () => number;
  timeoutMs: number;
  fetchFn: typeof fetch;
};

/**
 * A refusal one of the provider's accounts was answered, handed to the provider to say what it means for that account.
 *
 * The caller (a model endpoint that forwards requests on the provider's own wire) has only the bytes: the status, the
 * headers and the body as they came. How a usage limit is spelled in them is the provider's knowledge.
 */
export type ProviderAccountLimitContext = {
  provider: string;
  status: number;
  headers: Headers;
  body: string;
  /** The time the refusal was read (ms), for a reset stated as a delay. */
  now: number;
};

/**
 * What a refusal says about the account that got it, in the runtime's terms:
 *
 * - `account`: a usage window that covers the whole account is spent, and the provider stated when it resets. `reason`
 *   is the cooldown store's name for the window (`5h-limit`, `weekly-limit`, `usage-limit`).
 * - `model`: the window is one model's, so the account still serves its other models and is not rested.
 * - `unstated`: a usage limit on the account whose reset the refusal does not give; the runtime's burst rule decides.
 * - `throttle`: a passing refusal, not the account's usage (too many requests at once): nothing rests, a short retry
 *   on the same account serves.
 * - `recheck`: the key no longer serves this request as it was given (the model was refused under the key's rules, or
 *   the key itself was refused): whoever gave the key is worth asking again, once. Only an account whose key comes
 *   from a source the runtime can ask again acts on it (Player One AI plan accounts, `agents/providers/
 *   player-one-plan-refusal.ts`); for every other caller it is no limit at all.
 */
export type ProviderAccountLimit =
  | { kind: "account"; until: number; reason: string }
  | { kind: "model" }
  | { kind: "unstated" }
  | { kind: "throttle" }
  | { kind: "recheck"; cause: "model-refused" | "key-refused" };

/**
 * What the placer is told about one of the provider's accounts (account placement, part 4): the plan facts the auth
 * store already holds for it, from the account's sign-in identity. Never a credential.
 */
export type ProviderPlacementProfileContext = {
  provider: string;
  profileId: string;
  /** The provider's own plan code, such as `max` or `pro`. */
  plan?: string;
  planLabel?: string;
  /** The provider's rate tier, such as `default_claude_max_20x`. */
  rateTier?: string;
};

/**
 * What one of the provider's plans is worth to the placer (`agents/auth-profiles/placer.ts`), which knows nothing about
 * any provider in particular: its capacity relative to the provider's largest plan (`weight`, that one is 1), the
 * percent of a counted window at which the account takes no new session (`stopNewAt`; leave it out for the operator's
 * stop, `auth.placement.stopPercentLeft`, and name one only for a plan that must stop earlier), and the usage window
 * labels that count, the primary first (`windows`, as the provider's usage snapshot labels them).
 */
export type ProviderPlacementProfile = {
  weight: number;
  stopNewAt?: number;
  windows: readonly string[];
};

/**
 * Provider-owned auth-doctor hint input.
 *
 * Called when OAuth refresh fails and Player One wants a provider-specific repair
 * hint to append to the generic re-auth message. Use this for legacy profile-id
 * migrations or other provider-owned auth-store cleanup guidance.
 */
export type ProviderAuthDoctorHintContext = {
  config?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  profileId?: string;
};

/**
 * Provider-owned extra-param normalization before Player One builds its generic
 * stream option wrapper.
 *
 * Use this to set provider defaults or rewrite provider-specific config keys
 * into the merged `extraParams` object. Return the full next extraParams object.
 */
export type ProviderPrepareExtraParamsContext = {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  provider: string;
  modelId: string;
  extraParams?: Record<string, unknown>;
  thinkingLevel?: ThinkLevel;
};

/**
 * Provider-owned stream wrapper hook after Player One applies its generic
 * transport-independent wrappers.
 *
 * Use this for provider-specific payload/header/model mutations that still run
 * through the normal `pi-ai` stream path.
 */
export type ProviderWrapStreamFnContext = ProviderPrepareExtraParamsContext & {
  streamFn?: StreamFn;
  /**
   * Set when the turn's account is one derived from an account behind a router (`RouterDerivedAccount`): the
   * wrapper sends `<prefix>/<model>` so only that account answers. Absent for the connection's own pooled account.
   */
  routerAccount?: RouterAccountRoute;
};

/**
 * What a provider's own upstream needs for the LLM endpoint to forward an
 * OpenAI Responses request to it untouched (gateway/protocol-proxy-responses-forward.ts).
 *
 * A Responses client such as Codex CLI sends a wire that grows with every
 * release, so for a provider whose upstream speaks that wire the endpoint does
 * not translate: the body goes upstream as the caller wrote it and the reply
 * comes back as the upstream sent it. What is the PROVIDER'S is everything
 * that names the provider: which of its rows speak the wire, the upstream URL,
 * the fields and headers its upstream requires, which client headers it takes,
 * which reply headers a caller may see and what in an error is the operator's
 * own. The gateway keeps what is the route's: the model id, the scoped session,
 * `store: false`, the credential, the relay, the timeouts and the call log.
 */
export type ProviderResponsesForwardContext = {
  model: ProviderRuntimeModel;
  /** The caller's request body: a frozen shallow copy (nested objects are the caller's own). Read it, do not edit it. */
  body: Readonly<Record<string, unknown>>;
};

export type ProviderResponsesBodyContext = {
  model: ProviderRuntimeModel;
  /**
   * The copy that goes upstream (shallow: nested objects are the caller's own). Edit it in place. The gateway then
   * sets `model`, `store: false` and the scoped `prompt_cache_key` over whatever is here, and reads `stream` from it.
   */
  body: Record<string, unknown>;
};

export type ProviderResponsesHeadersContext = {
  model: ProviderRuntimeModel;
  /** The account's credential for this call. The gateway sets `authorization` from it, last. */
  credential: string;
  streaming: boolean;
  /** The caller's session scoped to the calling key, or undefined when it has none. */
  sessionId: string | undefined;
  /** What the caller sent, lower-cased. The provider names which of it goes upstream. */
  callerHeaders: Readonly<Record<string, string | string[] | undefined>>;
};

export type ProviderResponsesForward = {
  /** Whether this provider's upstream takes this request as it is. False sends it through the translating route. */
  forwards: (ctx: ProviderResponsesForwardContext) => boolean;
  /** The upstream URL for the row. The gateway refuses a URL whose origin is not the row's `baseUrl` origin: the credential goes there and nowhere else. */
  upstreamUrl: (model: ProviderRuntimeModel) => string;
  /** Edits the outgoing body for what the upstream requires. Returns the names of anything it left out, for the response header. */
  prepareBody?: (ctx: ProviderResponsesBodyContext) => { dropped?: string[] } | undefined;
  /**
   * The provider's headers for the call. May throw when the call cannot be made (a credential that names no
   * account). The caller's own credentials and connection framing (`authorization`, `x-api-key`, `cookie`,
   * `proxy-authorization`, `host`, `content-length`...) are not in `callerHeaders`.
   */
  requestHeaders?: (ctx: ProviderResponsesHeadersContext) => Record<string, string>;
  /**
   * Whether a reply header goes back to the caller, beyond the type, retry and request id the gateway always
   * relays. A cookie and the framing of the body (`set-cookie`, `content-length`, `content-encoding`,
   * `transfer-encoding`) never do, whatever this says.
   */
  relaysReplyHeader?: (name: string) => boolean;
  /**
   * Cuts what is the operator's own (an organisation, a project, a key) out of one string of an error body.
   * Absent, an error is relayed as the upstream wrote it: a provider whose errors quote such things must give one.
   */
  redactRefusalText?: (text: string) => string;
  /**
   * The body of the endpoint's own answer when a coding harness's pool has no account to serve until one resets (a
   * 429 whose `Retry-After` the gateway sets), in the words this provider's upstream uses for a spent usage window, so
   * a client that reads them ends its turn and says when to come back instead of retrying into the wait. `until` is
   * when the first account returns (ms). Absent: `{ error: { message, type: "rate_limit_error" } }`.
   */
  limitAnswer?: (ctx: { message: string; until: number }) => Record<string, unknown>;
};

/**
 * What a provider's own upstream needs for the LLM endpoint (and direct Messages callers)
 * to forward or shape an Anthropic Messages request (`gateway/protocol-proxy-anthropic-strict.ts`).
 *
 * The gateway keeps what is the route's: model resolution, harness-pool account walking,
 * rewriting a qualified/swapped `model` id, holding swapped bodies to the model's request
 * contract, origin verification, credential header placement, timeouts, relay and call log.
 * Everything specific to the provider's wire (subscription headers, OAuth betas, client headers, bearer vs API-key credential placement) lives
 * on this hook inside the provider extension.
 */
export type ProviderMessagesForwardRoute = "messages" | "count_tokens";

export type ProviderMessagesForwardContext = {
  model: ProviderRuntimeModel;
  route: ProviderMessagesForwardRoute;
};

export type ProviderMessagesBodyContext = {
  model: ProviderRuntimeModel;
  /** The account's credential for this attempt. Never logged. */
  credential: string;
  route: ProviderMessagesForwardRoute;
  /**
   * A frozen shallow copy of the request body (with any gateway model rewrite or swap already applied).
   * Return a replacement body object only when the provider needs to edit it; return undefined so the
   * gateway forwards the caller's original bytes untouched.
   */
  body: Readonly<Record<string, unknown>>;
};

export type ProviderMessagesBodyPreviewContext = {
  model: ProviderRuntimeModel;
  /** The account's credential for this attempt. Never logged. */
  credential: string;
  route: ProviderMessagesForwardRoute;
  /**
   * Lightweight top-level body preview scanned without parsing the full request payload
   * (`system` is either its preview value, or for an array, a 1-element array containing only `system[0]`).
   */
  bodyPreview: Readonly<{ system?: unknown }>;
};

export type ProviderMessagesHeadersContext = {
  model: ProviderRuntimeModel;
  /** The account's credential for this attempt. Never logged. */
  credential: string;
  route: ProviderMessagesForwardRoute;
  /**
   * Base headers already assembled by the route (defaults, model headers, caller wire headers),
   * lower-cased. Frozen shallow copy: read only.
   */
  headers: Readonly<Record<string, string>>;
  /** What the caller sent, lower-cased, with credentials and connection framing stripped. */
  callerHeaders: Readonly<Record<string, string | string[] | undefined>>;
};

export type ProviderMessagesHeadersResult = {
  /**
   * Extra or overriding headers to apply. Any credential or connection-framing header
   * (`authorization`, `x-api-key`, `cookie`, `host`, `content-length`, ...) is ignored here;
   * use `authHeader` to choose how the gateway places the account's credential.
   */
  headers?: Record<string, string>;
  /**
   * Which header carries the account's credential, written last by the gateway so nothing
   * can displace it. Defaults to `"x-api-key"`.
   */
  authHeader?: "x-api-key" | "authorization-bearer";
};

export type ProviderMessagesSignInHeadersContext = {
  model: { provider?: string; id?: string };
  /** The account's credential for this call. Never logged. */
  credential: unknown;
  /** Existing request headers on the call, if any. */
  headers?: Record<string, string | null>;
};

export type ProviderMessagesForward = {
  /** Whether this provider's forward hook applies to this row and route. */
  forwards: (ctx: ProviderMessagesForwardContext) => boolean;
  /**
   * Optional upstream URL for the row and route. The gateway refuses any URL whose origin
   * differs from the row's `baseUrl` origin: the credential goes there and nowhere else.
   */
  upstreamUrl?: (ctx: ProviderMessagesForwardContext) => string;
  /**
   * Optional pre-check before `prepareBody`. Return `false` only when `prepareBody` is guaranteed
   * to return `undefined` so the gateway can forward the caller's raw bytes without parsing the
   * full request body. When omitted, `prepareBody` always receives the full parsed body.
   */
  mayPrepareBody?: (ctx: ProviderMessagesBodyPreviewContext) => boolean;
  /**
   * Optional per-attempt body edit (for example, prepending a subscription system preamble).
   * Return undefined when nothing needs changing so the caller's bytes go upstream untouched.
   */
  prepareBody?: (ctx: ProviderMessagesBodyContext) => Record<string, unknown> | undefined;
  /**
   * Provider-specific request headers and credential header placement for a forwarded or
   * direct Messages call.
   */
  requestHeaders?: (ctx: ProviderMessagesHeadersContext) => ProviderMessagesHeadersResult | undefined;
  /**
   * Whether a reply header goes back to the caller beyond the route's defaults (`content-type`,
   * `retry-after`, `request-id`, `anthropic-*`). Cookies and connection/body framing headers
   * (`set-cookie`, `content-length`, `content-encoding`, `transfer-encoding`, `connection`,
   * `keep-alive`) are never relayed, whatever this says.
   */
  relaysReplyHeader?: (name: string) => boolean;
  /** Whether `credential` is a sign-in / subscription credential rather than a plain API key. */
  isSignInCredential?: (credential: unknown) => boolean;
  /** Betas required alongside a sign-in credential on the Messages wire. */
  signInBetas?: readonly string[];
  /** System preamble text required as the first text block for a sign-in credential on the Messages wire. */
  signInSystemPreamble?: string;
  /**
   * Adjusts headers for a pi-ai Messages call when the provider's sign-in route claims a client
   * identity above the compiled-in floor; returns `ctx.headers` unchanged when none applies.
   */
  signInClaimHeaders?: (ctx: ProviderMessagesSignInHeadersContext) => Record<string, string | null> | undefined;
  /**
   * Whether a model requires custom sign-in claim headers above the compiled-in floor (used to
   * decide whether simple-completion routing needs a claim wrapper).
   */
  needsSignInClaimHeaders?: (model: { provider?: string; id?: string }) => boolean;
};

/**
 * Provider-owned missing-auth message override.
 *
 * Runs only after Player One exhausts normal env/profile/config auth resolution
 * for the requested provider. Return a custom message to replace the generic
 * "No API key found" error.
 */
export type ProviderBuildMissingAuthMessageContext = {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  listProfileIds: (providerId: string) => string[];
};

/**
 * Built-in model suppression hook.
 *
 * Use this when a provider/plugin needs to hide stale upstream catalog rows or
 * replace them with a vendor-specific hint. This hook is consulted by model
 * resolution, model listing, and catalog loading.
 */
export type ProviderBuiltInModelSuppressionContext = {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  modelId: string;
};

export type ProviderBuiltInModelSuppressionResult = {
  suppress: boolean;
  errorMessage?: string;
};

/**
 * Provider-owned thinking policy input.
 *
 * Used by shared `/think`, ACP controls, and directive parsing to ask a
 * provider whether a model supports special reasoning UX such as xhigh or a
 * binary on/off toggle.
 */
export type ProviderThinkingPolicyContext = {
  provider: string;
  modelId: string;
};

/**
 * Provider-owned default thinking policy input.
 *
 * `reasoning` is the merged catalog hint for the selected model when one is
 * available. Providers can use it to keep "reasoning model => low" behavior
 * without re-reading the catalog themselves.
 */
export type ProviderDefaultThinkingPolicyContext = ProviderThinkingPolicyContext & {
  reasoning?: boolean;
};

/**
 * Provider-owned "modern model" policy input.
 *
 * Live smoke/model-profile selection uses this to keep provider-specific
 * inclusion/exclusion rules out of core.
 */
export type ProviderModernModelPolicyContext = {
  provider: string;
  modelId: string;
};

/**
 * Final catalog augmentation hook.
 *
 * Runs after Player One loads the discovered model catalog and merges configured
 * opt-in providers. Use this for forward-compat rows or vendor-owned synthetic
 * entries that should appear in `models list` and model pickers even when the
 * upstream registry has not caught up yet.
 */
export type ProviderAugmentModelCatalogContext = {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  entries: ModelCatalogEntry[];
};

/**
 * @deprecated Use ProviderCatalogOrder.
 */
export type ProviderDiscoveryOrder = ProviderCatalogOrder;

/**
 * @deprecated Use ProviderCatalogContext.
 */
export type ProviderDiscoveryContext = ProviderCatalogContext;

/**
 * @deprecated Use ProviderCatalogResult.
 */
export type ProviderDiscoveryResult = ProviderCatalogResult;

/**
 * @deprecated Use ProviderPluginCatalog.
 */
export type ProviderPluginDiscovery = ProviderPluginCatalog;

export type ProviderPluginWizardSetup = {
  choiceId?: string;
  choiceLabel?: string;
  choiceHint?: string;
  groupId?: string;
  groupLabel?: string;
  groupHint?: string;
  methodId?: string;
  /**
   * Interactive onboarding surfaces where this auth choice should appear.
   * Defaults to `["text-inference"]` when omitted.
   */
  onboardingScopes?: Array<"text-inference" | "image-generation">;
  /**
   * Optional model-allowlist prompt policy applied after this auth choice is
   * selected in configure/onboarding flows.
   *
   * Keep this UI-facing and static. Provider logic that needs runtime state
   * should stay in `run`/`runNonInteractive`.
   */
  modelAllowlist?: {
    allowedKeys?: string[];
    initialSelections?: string[];
    message?: string;
  };
};

/** Optional model-picker metadata shown in interactive provider selection flows. */
export type ProviderPluginWizardModelPicker = {
  label?: string;
  hint?: string;
  methodId?: string;
};

/** UI metadata that lets provider plugins appear in onboarding and configure flows. */
export type ProviderPluginWizard = {
  setup?: ProviderPluginWizardSetup;
  modelPicker?: ProviderPluginWizardModelPicker;
};

export type ProviderWebOAuthSessionState = {
  verifier: string;
  state: string;
  /** Optional PKCE challenge re-validated at token exchange (e.g. xAI). */
  challenge?: string;
  /** Optional token endpoint resolved at start time via discovery (e.g. xAI). */
  tokenEndpoint?: string;
  /** Opaque provider-owned session metadata carried from start to callback. */
  data?: Record<string, unknown>;
};

export type ProviderWebOAuthStartResult =
  | {
      ok: true;
      authUrl: string;
      flowType: "code" | "redirect";
      session: ProviderWebOAuthSessionState;
    }
  | {
      ok: false;
      error: string;
    };

export type ProviderWebOAuthLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

export type ProviderWebOAuthCallbackContext = {
  callbackValue: string;
  session: ProviderWebOAuthSessionState & { profileId?: string };
  log: ProviderWebOAuthLogger;
};

export type ProviderWebOAuthExchangeError =
  | {
      kind: "unreachable";
      networkCode: "request_timeout" | "network_error";
      cause?: unknown;
    }
  | {
      kind: "rejected";
      status: number;
      oauthErrorCode?: string;
    }
  | {
      kind: "incomplete_tokens";
    };

export type ProviderWebOAuthCallbackResult =
  | {
      ok: true;
      credential: {
        access: string;
        refresh: string;
        expires: number;
        clientId?: string;
      };
      idToken?: string;
      /**
       * Replace stored account metadata wholesale instead of merging with prior
       * same-account fields. Defaults to true when omitted; set false when
       * sign-in-only claims (such as OpenAI Codex orgName) must survive refresh.
       */
      replaceAccountMetadata?: boolean;
      /** Optional CLI login projection to trigger after storing the credential. */
      cliProjection?: {
        harness: string;
        order: "beforeFlush" | "afterFlush";
        onlyIfConnectedProfile?: boolean;
      };
    }
  | {
      ok: false;
      code:
        | "missing_input"
        | "session_expired"
        | "provider_error"
        | "state_mismatch"
        | "exchange_unreachable"
        | "exchange_rejected"
        | "incomplete_tokens";
      error?: string;
      /** True when the pending OAuth session should be deleted on this failure. */
      consumeSession?: boolean;
      exchangeError?: ProviderWebOAuthExchangeError;
    };

/** Provider-owned interactive browser OAuth sign-in (start + callback). */
export type ProviderWebOAuth = {
  start: () => Promise<ProviderWebOAuthStartResult> | ProviderWebOAuthStartResult;
  callback: (ctx: ProviderWebOAuthCallbackContext) => Promise<ProviderWebOAuthCallbackResult>;
};

/**
 * Static sign-in/refresh/identity/harness capability flags declared in
 * `1p.plugin.json` (`providerSignIn`) so sign-in routing, status backfill,
 * own-sign-in lookup, CLI projection, and boot warmup never cold-load
 * unrelated bundled plugins.
 */
export type ProviderSignInCapabilities = {
  webOAuth?: boolean;
  deviceSignIn?: boolean;
  accountIdentity?: boolean;
  refreshOAuth?: boolean;
  /** Harness routing id when this provider owns a machine-held vendor-CLI sign-in (`harnessSignIn`). */
  harnessSignIn?: string;
  /** Harness routing ids when this provider projects canonical OAuth credentials into CLI files (`cliProjection`). */
  cliProjection?: string[];
};

export type { HarnessCapabilities };

/**
 * The paired computer a vendor-CLI own sign-in is held on, and the CLI's home there when the agent has one of its own
 * (`home`, a folder under the account's home); no `home` is the account's own home.
 */
export type ProviderHarnessSignInComputer = { name: string; nodeId: string; home?: string };

/** Which sign-in on a computer: its node, and its home when not the account's own (a computer object is one). */
export type ProviderHarnessSignInTarget = { nodeId: string; home?: string };

/** A rest at the provider's limit (`until`), with `untilIfUnread` for a text-only limit when quota can't be read. */
export type ProviderHarnessSignInRest = { until: number; reason: string; untilIfUnread?: number };

/** What changes the machine-held account Arc keeps for a vendor-CLI own sign-in. */
export type ProviderHarnessSignInChange =
  | { kind: "failed"; status: Extract<MachineSignInStatus, "expired" | "needs-verifying"> }
  | { kind: "turn-ok" }
  | { kind: "resting"; rest: ProviderHarnessSignInRest }
  | { kind: "plan"; name: string }
  | { kind: "told"; status?: MachineSignInStatus; email?: string };

/** Writer callback for a session's changes to a machine-held account. */
export type ProviderHarnessSignInWrite = (params: {
  nodeId: string;
  home?: string;
  computerName?: string;
  now: number;
  change: ProviderHarnessSignInChange;
}) => Promise<unknown>;

/** One quota bucket reported by a machine-held vendor CLI (e.g. `agy usage --json`). */
export type ProviderHarnessQuotaBucket = {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  remainingPercent: number;
  usedPercent: number;
  resetAt?: number;
};

/** One model group of quota buckets reported by a machine-held vendor CLI. */
export type ProviderHarnessQuotaGroup = {
  id: string;
  name: string;
  description?: string;
  buckets: ProviderHarnessQuotaBucket[];
};

/** Cached machine-held CLI quota reading supplied by core to `ProviderHarnessSignIn.usageEntries`. */
export type ProviderHarnessQuotaReading = {
  status: "ok" | "not_reported";
  reason?: string;
  observedAt?: number;
  readAt?: number;
  stale?: boolean;
  nextRefreshAt?: number;
  groups: ProviderHarnessQuotaGroup[];
};

/** Status corner usage entry for a harness on its own machine-held sign-in. */
export type ProviderOwnSignInUsageEntry = Omit<ProviderUsageSnapshot, "provider" | "profileId"> & {
  provider: string;
  profileId: string;
  signIn: {
    harness: string;
    nodeId: string;
    /** The CLI's home on the computer when it is one of its own; none for the account's own home. */
    home?: string;
    computerName: string;
    agentIds: string[];
    /** Project ids the sign-in's agents belong to (populated server-side on `usage.status`). */
    projectIds?: string[];
    status?: MachineSignInStatus;
    email?: string;
    emailTold?: true;
    /** Status of the on-machine quota read (`"ok"` or `"not_reported"`; absent before first attempt). */
    quotaStatus?: "ok" | "not_reported";
    /** Reason when `quotaStatus === "not_reported"` (e.g. `"unsupported_version"` for agy < 1.5.30). */
    quotaReason?: string;
  };
  resting?: ProviderHarnessSignInRest;
};

/** One session's watcher for a machine-held sign-in. Never throws into the session. */
export type ProviderHarnessSignInWatch = {
  openFailed: (error: unknown) => void;
  turnFailed: (error: unknown) => void;
  /** Whether a turn's failure is the provider's limit, and when it lifts, where the failure says so. */
  limitOf?: (error: unknown) => { resetsAt?: number } | undefined;
  turnSucceeded: () => void;
  details: (now: number) => Record<string, unknown>;
};

/** Result of `harness_setup`'s account check for a vendor-CLI own sign-in. */
export type ProviderHarnessSignInSetupCheck = {
  id: "cli" | "acp" | "allowed" | "agent" | "account";
  ok: boolean;
  says: string;
  fix?: { by: "agent" | "operator"; step: string };
};

/** What `harness_setup` read about the agent's computer and machine-held account. */
export type ProviderHarnessSignInSetupRead = {
  computer: string;
  /** The agent's sign-in home of its own on the computer, which setup probed; none for the account's own home. */
  home?: string;
  profileId?: string;
  noComputer?: true;
  account?: MachineSignInCredential;
  emailRefused?: true;
};

/** Facts passed to `ProviderHarnessSignIn.formatAccountLine` for the `providers` tool's `action=list` output. */
export type ProviderMachineSignInLineFacts = {
  computerName?: string;
  status?: string;
  plan?: string;
  planAt?: number;
  email?: string;
  emailUnchecked?: boolean;
  onlyHarness?: string;
  onlyHarnessDisplayName?: string;
  restingUntil?: number;
};

/**
 * Core storage, machine-lookup, and ACP turn-usage helpers injected into a
 * `ProviderHarnessSignIn` hook so extensions stay leaf-only without importing
 * auth-store, machine-store, or session modules.
 */
export type ProviderHarnessSignInRuntimeContext = {
  provider: string;
  harness: string;
  readAccount: (target: ProviderHarnessSignInTarget) => MachineSignInCredential | undefined;
  accountState: (
    target: ProviderHarnessSignInTarget,
    now: number,
  ) => { account?: MachineSignInCredential; resting?: ProviderHarnessSignInRest };
  writeAccount: (params: {
    nodeId: string;
    home?: string;
    computerName?: string;
    now: number;
    change: ProviderHarnessSignInChange;
  }) => Promise<MachineSignInCredential | undefined>;
  listHarnessComputers: () => Array<{
    harness: string;
    computer: ProviderHarnessSignInComputer;
    agentIds: string[];
  }>;
  buildUsageEntry: (params: {
    harness: string;
    computer: ProviderHarnessSignInComputer;
    agentIds: string[];
    account?: MachineSignInCredential;
    resting?: ProviderHarnessSignInRest;
    displayName: string;
    windows?: ProviderUsageSnapshot["windows"];
    observedAt?: number;
    lastSuccessAt?: number;
    stale?: boolean;
    nextRefreshAt?: number;
    quotaStatus?: "ok" | "not_reported";
    quotaReason?: string;
  }) => ProviderOwnSignInUsageEntry;
  readMachineQuota?: (target: ProviderHarnessSignInTarget, now: number) => ProviderHarnessQuotaReading | undefined;
  turnUsageFromPromptResult: (usage: unknown) => HarnessTurnUsage | undefined;
  formatToldEmail: (account: MachineSignInCredential | undefined) => string | undefined;
};

/**
 * Extension-registered vendor-CLI own sign-in hook (`own-sign-in-on-machine`,
 * e.g. Google Antigravity CLI, or a future Claude Code / Codex own-sign-in pack).
 */
export type ProviderHarnessSignIn = {
  /** Harness routing id (e.g. "antigravity"). */
  harness: string;
  /** How a sentence names the account (e.g. "Google Antigravity account"). */
  accountWords: string;
  /** Optional prefix for expired sign-in start refusals (e.g. "the Google sign-in of"). */
  expiredRefusalPrefix?: string;
  /** Fallback default/note for the "Let my agents use it" switch when the catalogue omits it. */
  agentUseSwitch?: AgentUseProviderFacts;
  /** Optional data-only harness capabilities for future central orchestration (T-f557a90b9645). */
  capabilities?: HarnessCapabilities;
  /** Read the stored account for `target` (defaults to `ctx.readAccount(target)`). */
  accountFor?: (
    target: ProviderHarnessSignInTarget,
    ctx: ProviderHarnessSignInRuntimeContext,
  ) => MachineSignInCredential | undefined;
  /** Refusal sentence while the sign-in on `computer` rests at a limit; undefined when runnable. */
  restingRefusal: (
    params: {
      agentId: string;
      computer: ProviderHarnessSignInComputer;
      now: number;
      refused: "start" | "turn";
      /** When true, the words name neither the computer nor the sign-in's home. */
      redactLocations?: boolean;
    },
    ctx: ProviderHarnessSignInRuntimeContext,
  ) => string | undefined;
  /** Per-session watcher for sign-in failures, limits, and successes. */
  watch: (
    params: {
      sessionKey: string;
      agentId: string;
      computer: ProviderHarnessSignInComputer;
      now: () => number;
      write?: ProviderHarnessSignInWrite;
    },
    ctx: ProviderHarnessSignInRuntimeContext,
  ) => ProviderHarnessSignInWatch;
  /** Inspect a `session/new` answer for sign-in facts (such as plan tier). */
  sessionOpened?: (
    params: {
      sessionKey: string;
      computer: ProviderHarnessSignInComputer;
      answer: unknown;
      now: number;
      write?: ProviderHarnessSignInWrite;
    },
    ctx: ProviderHarnessSignInRuntimeContext,
  ) => void;
  /** Extract token usage from an ACP prompt answer's `usage` field (defaults to `ctx.turnUsageFromPromptResult`). */
  turnUsage?: (usage: unknown, ctx: ProviderHarnessSignInRuntimeContext) => HarnessTurnUsage | undefined;
  /** Status corner usage entries for every sign-in (computer and home) running this harness. */
  usageEntries: (ctx: ProviderHarnessSignInRuntimeContext) => ProviderOwnSignInUsageEntry[];
  /** Persist what the person told `harness_setup` (defaults to `ctx.writeAccount` with `kind: "told"`). */
  tell?: (
    params: {
      nodeId: string;
      home?: string;
      computerName: string;
      told: { email?: string; status?: MachineSignInStatus };
    },
    ctx: ProviderHarnessSignInRuntimeContext,
  ) => Promise<MachineSignInCredential | undefined>;
  /** `harness_setup` option description for this harness. */
  setupOption: (harness: HarnessDefinition) => string;
  /** `harness_setup` account readiness check for this harness. */
  checkAccount: (
    params: {
      harness: HarnessDefinition;
      row: { agentId: string; machine?: string | null } | undefined;
      read: ProviderHarnessSignInSetupRead | undefined;
    },
    ctx: ProviderHarnessSignInRuntimeContext,
  ) => ProviderHarnessSignInSetupCheck;
  /** Optional `providers` tool single-line account description for a machine sign-in row. */
  formatAccountLine?: (facts: ProviderMachineSignInLineFacts) => string;
  /** Parse stdout of the harness's read-only usage command (`canon.usage.args`) into model-group buckets. */
  parseUsageOutput?: (stdout: string) => ProviderHarnessQuotaGroup[] | undefined;
  /** Choose which reported quota group governs a start on `model` (undefined when default/unpinned). */
  quotaGroupForModel?: (
    model: string | undefined,
    groups: readonly ProviderHarnessQuotaGroup[],
  ) => ProviderHarnessQuotaGroup | undefined;
};

/** Symlink-safe filesystem helpers injected into `ProviderCliProjection` hooks. */
export type CliProjectionFileContext = {
  homeDir?: string;
  /** Resolve the real path under `~/<relativePath>`, following durability symlinks and creating parent dir at 0o700. */
  resolveRealPath: (relativePath: string) => string;
  /** Resolve the path under `~/<relativePath>` without creating directories. */
  resolvePath: (relativePath: string) => string;
  /** Read and parse a JSON file, returning null if absent or invalid. */
  readJson: (filePath: string) => unknown;
  /** Write JSON atomically with 0o600 file permissions and 0o700 parent dir hardening. */
  writeJsonAtomic: (filePath: string, data: unknown) => void;
};

/** Profile selection context passed to `ProviderCliProjection.selectProfile`. */
export type CliProjectionProfileSelectContext = {
  provider: string;
  harness: string;
  store: AuthProfileStore;
  resolveDefault: () => string | undefined;
};

/** Extension-registered CLI credential projection hook (projects a canonical OAuth login into a CLI's on-disk file). */
export type ProviderCliProjection = {
  /** Harness routing id (e.g. "claude", "codex"). */
  harness: string;
  /** Relative home folder under `~/` (e.g. ".claude", ".codex"). */
  homeName: string;
  /** Durable state folder under `<stateDir>/` symlinked from `~/<homeName>` on ephemeral-home tenants. */
  stateName: string;
  /** Optional profile selector override (defaults to `ctx.resolveDefault()`). */
  selectProfile?: (ctx: CliProjectionProfileSelectContext) => string | undefined;
  /** Whether the CLI's on-disk credential file is structurally usable (file-only, no keychain prompt). */
  hasCredentialFile: (ctx: CliProjectionFileContext) => boolean;
  /** Project a resolved OAuth credential into the CLI's on-disk login file. */
  projectCredential: (
    ctx: CliProjectionFileContext & {
      credential: ResolvedOAuthCredential; // secret-scan-ok: type annotation
    },
  ) => CliProvisionResult;
};

/**
 * Token fields returned by `ProviderPlugin.refreshOAuth`. Return only the
 * refreshed fields (`access`, `refresh`, `expires`, plus optional fields such
 * as `accountId`, `clientId`, `clientSecret`, or `idToken`) so the auth store
 * merges them onto the latest locked credential without clobbering concurrent
 * metadata writes made while the refresh exchange was in flight.
 */
export type ProviderOAuthRefreshResult = {
  access: string;
  refresh: string;
  expires: number;
  [key: string]: unknown;
};

export type ProviderDeviceCode = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresInMs: number;
  intervalMs: number;
};

export type ProviderDeviceCodeRequest = { ok: true; code: ProviderDeviceCode } | { ok: false; message: string };

export type ProviderDeviceUserTokens = {
  access: string;
  refresh: string;
  expires: number;
};

export type ProviderDeviceTokenPoll =
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "done"; tokens: ProviderDeviceUserTokens } // secret-scan-ok: type field, no value
  | { status: "denied" | "expired" | "failed"; code: string };

export type ProviderDeviceSignInVerification =
  | {
      ok: true;
      credential: {
        access: string;
        refresh: string;
        expires: number;
        clientId?: string;
      };
      account: StoredProviderAccount;
      replaceAccountMetadata?: boolean;
      /** Credential metadata keys to update after storing; undefined deletes a key. */
      accountFacts?: Record<string, string | undefined>;
      /** Optional structured log event name emitted when `accountFacts` changes stored metadata. */
      accountFactsLogEvent?: string;
      /** Hold billing-capable uses for operator approval when a new row is created. */
      holdBillingUses?: boolean;
      /** Human-readable external login identifier shown on completion (e.g. GitHub login). */
      login?: string;
    }
  | {
      ok: false;
      code: "exchange_rejected" | "exchange_unreachable";
      error: string;
    };

export type ProviderDeviceSignInMessages = {
  busy?: string;
  requestFailed?: (message: string) => string;
  expired?: string;
  denied?: string;
  failed?: (code: string) => string;
  cardPending?: string;
  cardDone?: (params: { login?: string; profileId?: string }) => string;
  cardEnded?: (status: string) => string;
};

/** Provider-owned OAuth device-code sign-in flow (request code, poll, verify tokens). */
export type ProviderDeviceSignIn = {
  requestCode: () => Promise<ProviderDeviceCodeRequest>;
  poll: (deviceCode: string) => Promise<ProviderDeviceTokenPoll>;
  verifyTokens: (params: { tokens: ProviderDeviceUserTokens }) => Promise<ProviderDeviceSignInVerification>; // secret-scan-ok: type field, no value
  slowDownStepMs?: number;
  messages?: ProviderDeviceSignInMessages;
};

export type ProviderFetchAccountIdentityContext = {
  provider: string;
  access?: string;
  idToken?: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
};

export type ProviderAccountIdentityResult = {
  account: StoredProviderAccount;
  /**
   * When true, merge fields onto an existing same-account record instead of
   * replacing wholesale (e.g., OpenAI Codex carries `orgName` only in the
   * sign-in `id_token`, not in later access-token refreshes). Defaults to false.
   */
  mergeExisting?: boolean;
};

export type ProviderModelSelectedContext = {
  config: PlayerOneConfig;
  model: string;
  prompter: WizardPrompter;
  agentDir?: string;
  workspaceDir?: string;
};

/** Text-inference provider capability registered by a plugin. */
export type ProviderPlugin = {
  id: string;
  pluginId?: string;
  label: string;
  /** Optional short description shown on the Add an account chooser card and connect dialog. */
  description?: string;
  docsPath?: string;
  aliases?: string[];
  /**
   * Provider-related env vars shown in setup/search/help surfaces.
   *
   * Keep entries in preferred display order. This can include direct auth env
   * vars or setup inputs such as OAuth client id/secret vars.
   */
  envVars?: string[];
  auth: ProviderAuthMethod[];
  /**
   * Preferred hook for plugin-defined provider catalogs.
   * Returns provider config/model definitions that merge into models.providers.
   */
  catalog?: ProviderPluginCatalog;
  /**
   * Legacy alias for catalog.
   * Kept for compatibility with existing provider plugins.
   */
  discovery?: ProviderPluginDiscovery;
  /**
   * Sync runtime fallback for model ids not present in the local catalog.
   *
   * Hook order:
   * 1. discovered/static model lookup
   * 2. plugin `resolveDynamicModel`
   * 3. core fallback heuristics
   * 4. generic provider-config fallback
   *
   * Keep this hook cheap and deterministic. If you need network I/O first, use
   * `prepareDynamicModel` to prime state for the async retry path.
   */
  resolveDynamicModel?: (ctx: ProviderResolveDynamicModelContext) => ProviderRuntimeModel | null | undefined;
  /**
   * Optional async prefetch for dynamic model resolution.
   *
   * Player One calls this only from async model resolution paths. After it
   * completes, `resolveDynamicModel` is called again.
   */
  prepareDynamicModel?: (ctx: ProviderPrepareDynamicModelContext) => Promise<void>;
  /**
   * Provider-owned transport normalization.
   *
   * Use this to rewrite a resolved model without forking the generic runner:
   * swap API ids, update base URLs, or adjust compat flags for a provider's
   * transport quirks.
   */
  normalizeResolvedModel?: (ctx: ProviderNormalizeResolvedModelContext) => ProviderRuntimeModel | null | undefined;
  /**
   * Static provider capability overrides consumed by shared transcript/tooling
   * logic.
   *
   * Use this when the provider behaves like OpenAI/Anthropic, needs transcript
   * sanitization quirks, or requires provider-family hints.
   */
  capabilities?: Partial<ProviderCapabilities>;
  /**
   * Provider-owned extra-param normalization before generic stream option
   * wrapping.
   *
   * Typical uses: set provider-default `transport`, map provider-specific
   * config aliases, or inject extra request metadata sourced from
   * `agents.defaults.models.<provider>/<model>.params`.
   */
  prepareExtraParams?: (ctx: ProviderPrepareExtraParamsContext) => Record<string, unknown> | null | undefined;
  /**
   * Provider-owned stream wrapper applied after generic Player One wrappers.
   *
   * Typical uses: provider attribution headers, request-body rewrites, or
   * provider-specific compat payload patches that do not justify a separate
   * transport implementation.
   */
  wrapStreamFn?: (ctx: ProviderWrapStreamFnContext) => StreamFn | null | undefined;
  /**
   * What the LLM endpoint needs to forward an OpenAI Responses request to this
   * provider's upstream untouched, instead of translating it. Absent: every
   * Responses request to this provider is translated.
   */
  responsesForward?: ProviderResponsesForward;
  /**
   * What the LLM endpoint (and direct Messages callers) need to forward or shape
   * an Anthropic Messages request for this provider's upstream (for example,
   * subscription OAuth headers, betas, user-agent claims and system preamble).
   * Absent: the strict Messages route forwards with plain `x-api-key` auth and
   * no provider-specific shaping.
   */
  messagesForward?: ProviderMessagesForward;
  /**
   * Whether the LLM endpoint may carry this provider's sign-in (an OAuth or
   * token credential rather than a key) to this row's upstream
   * (gateway/protocol-proxy-carried-credentials.ts). The gateway asks it only
   * for a row on a wire whose adapter can send a sign-in from the credential, so the provider names which of its rows are its sign-in's
   * own connection (its wire, its origin). Absent or false, the row takes a key.
   */
  carriesSignIn?: (model: ProviderRuntimeModel) => boolean;
  /**
   * Runtime auth exchange hook.
   *
   * Called after Player One resolves the raw configured credential but before the
   * runner stores it in runtime auth storage. This lets plugins exchange a
   * source credential (for example a GitHub token) into a short-lived runtime
   * token plus optional base URL override.
   */
  prepareRuntimeAuth?: (
    ctx: ProviderPrepareRuntimeAuthContext,
  ) => Promise<ProviderPreparedRuntimeAuth | null | undefined>;
  /**
   * Static usage-meter metadata mirroring `providerUsage[id]` in `1p.plugin.json`.
   * Lets core route usage auth and cooldown meters without cold-loading plugins.
   */
  usage?: ProviderUsageMetadata;
  /**
   * Usage/billing auth resolution hook.
   *
   * Called by provider-usage surfaces (`/usage`, status snapshots, reporting).
   * Use this when a provider's usage endpoint needs provider-owned token
   * extraction, blob parsing, or alias handling.
   */
  resolveUsageAuth?: (
    ctx: ProviderResolveUsageAuthContext,
  ) => Promise<ProviderResolvedUsageAuth | null | undefined> | ProviderResolvedUsageAuth | null | undefined;
  /**
   * Usage/quota snapshot fetch hook.
   *
   * Called after `resolveUsageAuth` by `/usage` and related reporting surfaces.
   * Use this when the provider's usage endpoint or payload shape is
   * provider-specific and you want that logic to live with the provider plugin
   * instead of the core switchboard.
   */
  fetchUsageSnapshot?: (
    ctx: ProviderFetchUsageSnapshotContext,
  ) => Promise<ProviderUsageSnapshot | null | undefined> | ProviderUsageSnapshot | null | undefined;
  /**
   * The limit resets this provider grants, as the requests that read them. Taken only from a bundled plugin or a
   * trusted operator extension: these requests carry the account's sign-in.
   */
  limitResets?: ProviderLimitResetSupport;
  /**
   * Provider-owned missing-auth message override.
   *
   * Return a custom message when the provider wants a more specific recovery
   * hint than Player One's generic auth-store guidance.
   */
  buildMissingAuthMessage?: (ctx: ProviderBuildMissingAuthMessageContext) => string | null | undefined;
  /**
   * Provider-owned connection write validation (`providers.connect` /
   * `providers.upsert`). Return a plain-word problem string to refuse the write,
   * or `undefined`/`null` when acceptable.
   */
  validateConnectionWrite?: (write: ProviderConnectionWriteValidationInput) => string | null | undefined;
  /**
   * Provider-owned credential proof before linking a key/token. Resolves when
   * the provider accepts the credential (optionally returning metadata to store
   * on the profile) and throws when refused or unreachable.
   */
  validateCredential?: (
    params: ProviderCredentialValidationInput,
  ) => Promise<void | ProviderCredentialValidationResult>;
  /**
   * Provider-owned built-in model suppression.
   *
   * Return `{ suppress: true }` to hide a stale upstream row. Include
   * `errorMessage` when Player One should surface a provider-specific hint for
   * direct model resolution failures.
   */
  suppressBuiltInModel?: (
    ctx: ProviderBuiltInModelSuppressionContext,
  ) => ProviderBuiltInModelSuppressionResult | null | undefined;
  /**
   * Provider-owned final catalog augmentation.
   *
   * Return extra rows to append to the final catalog after discovery/config
   * merging. Player One deduplicates by `provider/id`, so plugins only need to
   * describe the desired supplemental rows.
   */
  augmentModelCatalog?: (
    ctx: ProviderAugmentModelCatalogContext,
  ) =>
    | Array<ModelCatalogEntry>
    | ReadonlyArray<ModelCatalogEntry>
    | Promise<Array<ModelCatalogEntry> | ReadonlyArray<ModelCatalogEntry> | null | undefined>
    | null
    | undefined;
  /**
   * Per-wire base URL mapping for multi-wire router providers (generalizes
   * `KNOWN_PROVIDERS[id].baseUrlByApi`).
   */
  wireBaseUrls?: ProviderRouterWireBaseUrlsFn;
  /**
   * Enriches dynamically discovered `/models` entries inside the single
   * `ModelRegistry` path with canonical catalogue matches, per-model wires,
   * and honest unknown-metadata markers.
   */
  enrichDiscoveredModels?: (ctx: ProviderEnrichDiscoveredModelsContext) => EnrichedRouterModel[] | null | undefined;
  /**
   * Probes which wire surfaces and model features (native Anthropic wire,
   * prompt caching, thinking, session affinity) a router connection preserves.
   */
  probeRouterCapabilities?: (
    ctx: ProviderProbeRouterCapabilitiesContext,
  ) => Promise<RouterCapabilityReport | null | undefined>;
  /**
   * Declares what is behind a router: each company and plan, its accounts when
   * known, and the router model ids it serves. Core sanitises and caches the
   * answer per provider with discovery; the picker, usage and Accounts read it.
   */
  describeUpstreams?: (ctx: ProviderDescribeUpstreamsContext) => RouterUpstream[] | null | undefined;
  /**
   * The router answers `/v1/models` per client key, so core discovers once per account with that account's own key
   * and routes a model only to the accounts whose list carries it (`ProviderRouterCapabilities.perKeyModels`).
   */
  perKeyModels?: true;
  /**
   * Reads what a router's management API reports about the accounts behind it (plan-v2 B-2), with the management key
   * core resolved from the router panel's link. Called only on the bundled plugin that owns the provider's
   * `"router-management"` usage, never through an operator attachment. Return the answers raw: core strips them
   * before `describeUpstreams` sees them.
   */
  readRouterManagement?: (ctx: ProviderReadRouterManagementContext) => Promise<RouterManagementRead>;
  /**
   * Names accounts behind a router through its management API (A-1201-12): one allow-listed write per account, with
   * the same key, root and guarded fetch as `readRouterManagement`, and only on the same bundled owner. Core decides
   * which accounts and which names; the plugin writes each in order, never one the router shows as already named, and
   * stops at the first failure.
   */
  assignRouterAccountPrefixes?: (ctx: ProviderAssignRouterAccountPrefixesContext) => Promise<RouterAccountNamingWrite>;
  /**
   * Provider-owned binary thinking toggle.
   *
   * Return true when the provider exposes a coarse on/off reasoning control
   * instead of the normal multi-level ladder shown by `/think`.
   */
  isBinaryThinking?: (ctx: ProviderThinkingPolicyContext) => boolean | undefined;
  /**
   * Provider-owned xhigh reasoning support.
   *
   * Return true only for models that should expose the `xhigh` thinking level.
   */
  supportsXHighThinking?: (ctx: ProviderThinkingPolicyContext) => boolean | undefined;
  /**
   * Provider-owned default thinking level.
   *
   * Use this to keep model-family defaults (for example Claude 4.6 =>
   * adaptive) out of core command logic.
   */
  resolveDefaultThinkingLevel?: (
    ctx: ProviderDefaultThinkingPolicyContext,
  ) => "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive" | null | undefined;
  /**
   * Provider-owned "modern model" matcher used by live profile/smoke filters.
   *
   * Return true when the given provider/model ref should be treated as a
   * preferred modern model candidate.
   */
  isModernModelRef?: (ctx: ProviderModernModelPolicyContext) => boolean | undefined;
  wizard?: ProviderPluginWizard;
  /**
   * Provider-owned auth-profile API-key formatter.
   *
   * Player One uses this when a stored auth profile is already valid and needs to
   * be converted into the runtime `apiKey` string expected by the provider. Use
   * this for providers whose auth profile stores extra metadata alongside the
   * bearer token (for example Gemini CLI's `{ token, projectId }` payload).
   */
  formatApiKey?: (cred: AuthProfileCredential) => string;
  /**
   * Legacy auth-profile ids that should be retired.
   *
   * Use this when a provider plugin replaces an older core-managed profile id
   * and wants cleanup/migration messaging to live with the provider instead of
   * in hardcoded doctor tables.
   */
  deprecatedProfileIds?: string[];
  /**
   * Provider-owned interactive browser OAuth sign-in (`onboard.oauth.start` and
   * `onboard.oauth.callback`). Core auth-profiles owns the pending session map,
   * durable trail, Vault storage and config registration; the provider owns the
   * authorize URL, PKCE/discovery conventions and token exchange.
   */
  webOAuth?: ProviderWebOAuth;
  /**
   * Provider-owned OAuth device-code sign-in (`onboard.oauth.start` and
   * `onboard.oauth.status`). Core owns session caps, polling timers, chat cards
   * and Vault storage; the provider owns the device-code request, poll and
   * post-approval token verification.
   */
  deviceSignIn?: ProviderDeviceSignIn;
  /**
   * Provider-owned account identity lookup behind an OAuth credential (email,
   * plan, org). Called at connect time, after manual refresh and during lazy
   * backfill; best-effort and returns null/undefined when unavailable.
   */
  fetchAccountIdentity?: (
    ctx: ProviderFetchAccountIdentityContext,
  ) => Promise<ProviderAccountIdentityResult | null | undefined> | ProviderAccountIdentityResult | null | undefined;
  /**
   * Provider-owned OAuth refresh.
   *
   * Player One calls this before falling back to the shared `pi-ai` OAuth
   * refreshers. Return only the newly issued token fields (never a copy of the
   * pre-exchange credential) so the locked store merge preserves concurrent
   * metadata updates.
   */
  refreshOAuth?: (cred: ResolvedOAuthCredential, signal?: AbortSignal) => Promise<ProviderOAuthRefreshResult>;
  /**
   * Provider-owned auth-doctor hint.
   *
   * Return a multiline repair hint when OAuth refresh fails and the provider
   * wants to steer users toward a specific auth-profile migration or recovery
   * path. Return nothing to keep Player One's generic error text.
   */
  buildAuthDoctorHint?: (
    ctx: ProviderAuthDoctorHintContext,
  ) => string | Promise<string | null | undefined> | null | undefined;
  /**
   * Provider-owned reading of a usage limit off a refusal.
   *
   * Called by a model endpoint that forwarded a request on the provider's own wire and got a refusal back, so the
   * account can be rested until the reset the provider stated. Return nothing when the refusal is not a usage limit
   * this provider words in its own way: the runtime's generic reading of a rate limit then applies.
   */
  readAccountLimit?: (ctx: ProviderAccountLimitContext) => ProviderAccountLimit | null | undefined;
  /**
   * Provider-owned placement profile: what the account's plan is worth when the placer chooses the account a new
   * session starts on. Return nothing for an account with no known plan: the placer then reads it as weight 1, a stop
   * at 90% and the snapshot's first account-wide window only.
   */
  placementProfile?: (ctx: ProviderPlacementProfileContext) => ProviderPlacementProfile | null | undefined;
  /**
   * The coding harnesses of the provider's own family, by the name their routing scope uses (`claude` for Claude
   * Code, `codex` for Codex). A plan account of this provider (one that cannot bill, such as a sign-in to a
   * subscription) joins those harnesses' account pools by itself, a later sign-in too, until someone takes it out. A
   * key, or a plan that can bill, does while it is on for chat.
   */
  familyHarnesses?: readonly string[];
  /**
   * Provider-owned vendor-CLI own sign-in hook (`own-sign-in-on-machine`, e.g.
   * Google Antigravity CLI). Kept manifest-first via `providerSignIn[id].harnessSignIn`
   * so boots without an account never load the extension's JS.
   */
  harnessSignIn?: ProviderHarnessSignIn;
  /**
   * Provider-owned CLI credential projection hook(s): projects a canonical OAuth
   * account into a coding-harness CLI's on-disk login (e.g. Claude Code, Codex).
   */
  cliProjection?: ProviderCliProjection | readonly ProviderCliProjection[];
  /**
   * Provider-owned "Let my agents use it" switch default and note (used when the
   * model catalogue does not override a field). Mirrored in `providerAgentUse` in
   * `1p.plugin.json` so read paths never cold-load bundled plugins.
   */
  agentUseSwitch?: AgentUseProviderFacts;
  onModelSelected?: (ctx: ProviderModelSelectedContext) => Promise<void>;
};

export type ProviderConnectCardAuth = "api_key" | "oauth" | "device_code" | "token" | "keyless" | "assistant_setup";

export type ProviderConnectCardMeta = {
  /** Stable card identifier (e.g. `"claude-code"`, `"anthropic-api"`, `"codex"`). */
  cardId: string;
  /** Optional provider id when a manifest owns multiple providers. */
  provider?: string;
  /** Human-readable card title (e.g. `"Claude Subscription"`, `"Anthropic API key"`). */
  title: string;
  subtitle?: string;
  auth: ProviderConnectCardAuth;
  /** Surfaces in the Quick Add strip on Admin > Accounts. */
  quickAdd?: boolean;
  quickAddOrder?: number;
  /** Human label for the OAuth flow (e.g. `"Claude"`, `"ChatGPT"`, `"SuperGrok"`). */
  oauthProviderLabel?: string;
  /** Verification URL for device-code flows (e.g. `"https://github.com/login/device"`). */
  deviceVerifyUrl?: string;
  docsUrl?: string;
  termsUrl?: string;
  /** Never listed in Add an account (a provider whose accounts only its own service makes, such as Player One Trial). */
  hiddenFromAdd?: true;
  /** The customer's data terms for this provider are the platform's own, accepted at sign-up, so the third-party data-terms box isn't shown. */
  coveredByPlatformTerms?: true;
};

export type ProviderHeaderChipMode = "usage" | "token-count" | "sign-in" | "none";

export type ProviderUiMeta = {
  displayName?: string;
  /** Built-in icon token or relative SVG/PNG asset. */
  logo?: string;
  /** Service grouping key. */
  familyId?: string;
  headerChipMode?: ProviderHeaderChipMode;
};

export type ProviderConnectionWriteValidationInput = {
  id: string;
  type?: string;
  baseUrl?: string;
  api?: string;
  meta?: Record<string, unknown>;
};

export type ProviderCredentialValidationInput = {
  apiKey: string;
  baseUrl?: string;
};

export type ProviderCredentialValidationResult = {
  metadata?: Record<string, string>;
};

/** Options for `api.registerProvider`. */
export type ProviderRegistrationOptions = {
  /**
   * Cleanly replace an existing lower-precedence provider registration with the
   * same canonical provider id instead of colliding. Trusted operator extensions
   * only, and the provider id must be declared in both `providers` and
   * `providerReplaces` in `1p.plugin.json`.
   */
  replace?: boolean;
};

/**
 * Connection-mode attachment contributed onto an existing provider id without
 * duplicating the base provider plugin (for example, an operator subscription
 * pack attaching OAuth/sign-in, forwarding, usage, and CLI projection hooks
 * onto `anthropic` or `xai`). Trusted operator extensions only, and `providerId`
 * must be declared in `providerAttachments` in `1p.plugin.json`.
 */
export type ProviderConnectionAttachment = Pick<
  ProviderPlugin,
  | "envVars"
  | "deprecatedProfileIds"
  | "prepareExtraParams"
  | "wrapStreamFn"
  | "responsesForward"
  | "messagesForward"
  | "carriesSignIn"
  | "prepareRuntimeAuth"
  | "usage"
  | "resolveUsageAuth"
  | "fetchUsageSnapshot"
  | "limitResets"
  | "buildMissingAuthMessage"
  | "validateConnectionWrite"
  | "validateCredential"
  | "formatApiKey"
  | "webOAuth"
  | "deviceSignIn"
  | "fetchAccountIdentity"
  | "refreshOAuth"
  | "buildAuthDoctorHint"
  | "readAccountLimit"
  | "placementProfile"
  | "familyHarnesses"
  | "harnessSignIn"
  | "cliProjection"
  | "agentUseSwitch"
> & {
  /** Canonical provider id this attachment extends. */
  providerId: string;
  /** Optional additive CLI/onboarding auth methods merged onto the base provider. */
  auth?: ProviderAuthMethod[];
};

/** Built-in connection adapters that an operator extension may supply a managed OAuth client for. */
export type ConnectionClientAdapterId = "google-workspace" | "microsoft-365" | "onedrive" | "dropbox";

/** Neutral capability vocabulary shared across plugin-provided connection clients. */
export type ConnectionClientCapability = "email.send" | "calendar" | "drive.picked" | "storage";

export type ConnectionClientOfferResult = { offer: true } | { offer: false; reason: string };

export type ConnectionClientMayOfferInput = {
  adapter: ConnectionClientAdapterId;
  projectId?: string;
  signal?: AbortSignal;
};

export type ConnectionClientStartInput = {
  adapter: ConnectionClientAdapterId;
  /** Non-empty subset of the client's declared capabilities for this adapter. */
  capabilities: readonly ConnectionClientCapability[];
  /** PKCE S256 code challenge (43-char base64url) created by the runtime. */
  pkceChallenge: string;
  /** Public host (no scheme/path; port only if non-default) for `/oauth/brokered/callback`. */
  returnHost: string;
  /** Runtime's opaque intent id (`[A-Za-z0-9_-]{32,128}`), returned on `/oauth/brokered/callback?intent=...`. */
  intentId: string;
  signal?: AbortSignal;
};

export type ConnectionClientStartResult = {
  authorizationUrl: string;
  /** Epoch milliseconds when the remote authorization state expires. */
  expiresAt: number;
};

export type ConnectionClientCollectInput = {
  adapter: ConnectionClientAdapterId;
  /** One-time pickup handle from `/oauth/brokered/callback?handle=...`. */
  handle: string;
  /** PKCE verifier created by the runtime at start and stored on the intent row. */
  pkceVerifier: string;
  signal?: AbortSignal;
};

export type ConnectionClientAccount = {
  email?: string;
  id?: string;
};

export type ConnectionClientCollectResult = {
  /** Opaque sealed credential blob stored verbatim in Vault; never logged or inspected by the runtime. */
  connection: string;
  /** Short-lived access token; never persisted or logged. */
  accessToken: string; // secret-scan-ok: type definition only
  /** Access token expiry in epoch milliseconds. */
  expiresAt: number;
  /** Full provider scope strings as granted by the provider. */
  scopes: string[];
  /** Neutral capability names satisfied by the granted scopes; the runtime decides features from this. */
  capabilities: ConnectionClientCapability[];
  account: ConnectionClientAccount;
};

export type ConnectionClientAccessTokenInput = {
  adapter: ConnectionClientAdapterId;
  /** Opaque credential blob read from Vault. */
  connection: string;
  forceRefresh?: boolean;
  signal?: AbortSignal;
};

export type ConnectionClientAccessTokenResult = {
  /** Short-lived access token; never persisted or logged. */
  accessToken: string; // secret-scan-ok: type definition only
  /** Access token expiry in epoch milliseconds. */
  expiresAt: number;
  /** Present when rotated or re-sealed; the runtime writes back to Vault in place. */
  connection?: string;
};

export type ConnectionClientRevokeInput = {
  adapter: ConnectionClientAdapterId;
  /** Opaque credential blob read from Vault. */
  connection: string;
  signal?: AbortSignal;
};

/**
 * Structured error codes a registered connection client may attach to a thrown Error
 * as `(err as { code?: ConnectionClientErrorCode }).code`.
 */
export type ConnectionClientErrorCode =
  | "reconnect_required"
  | "invalid_connection"
  | "wrong_instance"
  | "instance_disabled"
  | "unauthenticated"
  | "host_not_verified"
  | "invalid_handle"
  | "invalid_request"
  | "rate_limited"
  | "provider_unavailable"
  | "unavailable";

/**
 * External OAuth client contributed by an operator extension for built-in connection adapters.
 * Operator extensions only; `id` must be listed in manifest `connectionClients` in `1p.plugin.json`.
 */
export type ConnectionClientRegistration = {
  /** Stable client id matching an entry in manifest `connectionClients` (persisted in Vault bundles). */
  id: string;
  /** Connection adapters covered by this client. */
  adapters: readonly ConnectionClientAdapterId[];
  /** Capabilities this client supports per covered adapter. */
  capabilities: Readonly<Partial<Record<ConnectionClientAdapterId, readonly ConnectionClientCapability[]>>>;
  /** Asked whenever the Connections page or a Connect card is drawn; sync or async. */
  mayOffer: (
    input: ConnectionClientMayOfferInput,
  ) => ConnectionClientOfferResult | Promise<ConnectionClientOfferResult>;
  start: (input: ConnectionClientStartInput) => Promise<ConnectionClientStartResult>;
  collect: (input: ConnectionClientCollectInput) => Promise<ConnectionClientCollectResult>;
  accessToken: (input: ConnectionClientAccessTokenInput) => Promise<ConnectionClientAccessTokenResult>;
  revoke: (input: ConnectionClientRevokeInput) => Promise<void>;
};

export type WebSearchProviderId = string;

/**
 * The key and endpoint a search runs with: the connection (Admin → Accounts)
 * of the provider the plugin names in `connection`, handed over by the provider
 * access seam just before the call. Never a key from the environment or the
 * config (plan one-provider-connection, phase 4).
 */
export type WebSearchConnection = {
  apiKey: string;
  baseUrl?: string;
  wireModelId?: string;
  fetch?: typeof fetch;
};

export type WebSearchProviderToolDefinition = {
  description: string;
  parameters: Record<string, unknown>;
  /**
   * Runs one search. A provider that names a `connection` is called with it,
   * resolved by the core (web-search/runtime.ts); when the connection cannot
   * serve, the core answers with the reason and `execute` is never called. A
   * keyless provider is called with none.
   */
  execute: (args: Record<string, unknown>, connection?: WebSearchConnection) => Promise<Record<string, unknown>>;
};

export type WebSearchProviderContext = {
  config?: PlayerOneConfig;
  searchConfig?: Record<string, unknown>;
  runtimeMetadata?: RuntimeWebSearchMetadata;
};

export type WebSearchProviderPlugin = {
  id: WebSearchProviderId;
  label: string;
  hint: string;
  /**
   * The provider whose connection the search runs on (`google` for Gemini,
   * `brave` for Brave): its key and endpoint, through the provider access seam.
   * Connecting it is all a search needs, and "auto" considers a provider only
   * while its connection can serve. Absent for a search that needs no key
   * (DuckDuckGo).
   */
  connection?: string;
  docsUrl?: string;
  autoDetectOrder?: number;
  applySelectionConfig?: (config: PlayerOneConfig) => PlayerOneConfig;
  createTool: (ctx: WebSearchProviderContext) => WebSearchProviderToolDefinition | null;
  /**
   * The provider's own test of one account, run by Test on the Accounts page
   * (account-test/contract.ts): a free key check where the API has one, else
   * the cheapest real call of its kind, saying which it ran.
   */
  testAccount?: ProviderAccountTest;
};

export type PluginWebSearchProviderEntry = WebSearchProviderPlugin & {
  pluginId: string;
};

/** Speech capability registered by a plugin. */
export type SpeechProviderPlugin = {
  id: SpeechProviderId;
  label: string;
  aliases?: string[];
  models?: readonly string[];
  voices?: readonly string[];
  /**
   * The provider whose connection it speaks on (`openai`, `elevenlabs`): its
   * key and endpoint, through the provider access seam, handed to each call as
   * `connection`. The provider is configured while that connection can serve.
   * Absent for a voice that needs no key (Microsoft's).
   */
  connection?: string;
  /** Whether a provider that names no `connection` is set up; absent: it is. */
  isConfigured?: (ctx: SpeechProviderConfiguredContext) => boolean;
  synthesize: (req: SpeechSynthesisRequest) => Promise<SpeechSynthesisResult>;
  synthesizeTelephony?: (req: SpeechTelephonySynthesisRequest) => Promise<SpeechTelephonySynthesisResult>;
  listVoices?: (req: SpeechListVoicesRequest) => Promise<SpeechVoiceOption[]>;
  /**
   * The provider's own test of one account, run by Test on the Accounts page
   * (account-test/contract.ts): a free key check where the API has one, else
   * the cheapest real call of its kind, saying which it ran.
   */
  testAccount?: ProviderAccountTest;
};

export type PluginSpeechProviderEntry = SpeechProviderPlugin & {
  pluginId: string;
};

export type MediaUnderstandingProviderPlugin = MediaUnderstandingProvider;
export type ImageGenerationProviderPlugin = ImageGenerationProvider;

export type PlayerOnePluginGatewayMethod = {
  method: string;
  handler: GatewayRequestHandler;
};

// =============================================================================
// Plugin Commands
// =============================================================================

/**
 * Context passed to plugin command handlers.
 */
export type PluginCommandContext = {
  /** The sender's identifier (e.g., Telegram user ID) */
  senderId?: string;
  /** The channel/surface (e.g., "telegram", "discord") */
  channel: string;
  /** Provider channel id (e.g., "telegram") */
  channelId?: ChannelId;
  /** Whether the sender is on the allowlist */
  isAuthorizedSender: boolean;
  /** Runtime client scopes for internal control-plane callers */
  gatewayClientScopes?: string[];
  /** Runtime client device id for internal control-plane callers */
  gatewayClientDeviceId?: string;
  /** Raw command arguments after the command name */
  args?: string;
  /** The full normalized command body */
  commandBody: string;
  /** Current Player One configuration */
  config: PlayerOneConfig;
  /** Raw "From" value (channel-scoped id) */
  from?: string;
  /** Raw "To" value (channel-scoped id) */
  to?: string;
  /** Account id for multi-account channels */
  accountId?: string;
  /** Thread/topic id if available */
  messageThreadId?: string | number;
  requestConversationBinding: (
    params?: PluginConversationBindingRequestParams,
  ) => Promise<PluginConversationBindingRequestResult>;
  detachConversationBinding: () => Promise<{ removed: boolean }>;
  getCurrentConversationBinding: () => Promise<PluginConversationBinding | null>;
};

export type PluginConversationBindingRequestParams = {
  summary?: string;
  detachHint?: string;
};

export type PluginConversationBindingResolutionDecision = "allow-once" | "allow-always" | "deny";

export type PluginConversationBinding = {
  bindingId: string;
  pluginId: string;
  pluginName?: string;
  pluginRoot: string;
  channel: string;
  accountId: string;
  conversationId: string;
  parentConversationId?: string;
  threadId?: string | number;
  boundAt: number;
  summary?: string;
  detachHint?: string;
};

export type PluginConversationBindingRequestResult =
  | {
      status: "bound";
      binding: PluginConversationBinding;
    }
  | {
      status: "pending";
      approvalId: string;
      reply: ReplyPayload;
    }
  | {
      status: "error";
      message: string;
    };

export type PluginConversationBindingResolvedEvent = {
  status: "approved" | "denied";
  binding?: PluginConversationBinding;
  decision: PluginConversationBindingResolutionDecision;
  request: {
    summary?: string;
    detachHint?: string;
    requestedBySenderId?: string;
    conversation: {
      channel: string;
      accountId: string;
      conversationId: string;
      parentConversationId?: string;
      threadId?: string | number;
    };
  };
};

/** Result returned by a plugin command handler. */
export type PluginCommandResult = ReplyPayload;

/**
 * Handler function for plugin commands.
 */
export type PluginCommandHandler = (ctx: PluginCommandContext) => PluginCommandResult | Promise<PluginCommandResult>;

/**
 * Definition for a plugin-registered command.
 */
export type PlayerOnePluginCommandDefinition = {
  /** Command name without leading slash (e.g., "tts") */
  name: string;
  /**
   * Optional native-command aliases for slash/menu surfaces.
   * `default` applies to all native providers unless a provider-specific
   * override exists (for example `{ default: "talkvoice", discord: "voice2" }`).
   */
  nativeNames?: Partial<Record<string, string>> & { default?: string };
  /** Description shown in /help and command menus */
  description: string;
  /** Whether this command accepts arguments */
  acceptsArgs?: boolean;
  /** Whether only authorized senders can use this command (default: true) */
  requireAuth?: boolean;
  /** The handler function */
  handler: PluginCommandHandler;
};

export type PluginInteractiveChannel = "telegram" | "discord" | "slack";

export type PluginInteractiveButtons = Array<
  Array<{ text: string; callback_data: string; style?: "danger" | "success" | "primary" }>
>;

export type PluginInteractiveTelegramHandlerResult = {
  handled?: boolean;
} | void;

export type PluginInteractiveTelegramHandlerContext = {
  channel: "telegram";
  accountId: string;
  callbackId: string;
  conversationId: string;
  parentConversationId?: string;
  senderId?: string;
  senderUsername?: string;
  threadId?: number;
  isGroup: boolean;
  isForum: boolean;
  auth: {
    isAuthorizedSender: boolean;
  };
  callback: {
    data: string;
    namespace: string;
    payload: string;
    messageId: number;
    chatId: string;
    messageText?: string;
  };
  respond: {
    reply: (params: { text: string; buttons?: PluginInteractiveButtons }) => Promise<void>;
    editMessage: (params: { text: string; buttons?: PluginInteractiveButtons }) => Promise<void>;
    editButtons: (params: { buttons: PluginInteractiveButtons }) => Promise<void>;
    clearButtons: () => Promise<void>;
    deleteMessage: () => Promise<void>;
    /**
     * Answers the press itself, once: stops the button's spinner and, with
     * `text`, shows it as a short notice over the chat (Telegram's callback
     * answer, at most 200 characters). A press the handler leaves unanswered
     * is answered without a notice when the handler returns.
     */
    acknowledge?: (params?: { text?: string }) => Promise<void>;
  };
  requestConversationBinding: (
    params?: PluginConversationBindingRequestParams,
  ) => Promise<PluginConversationBindingRequestResult>;
  detachConversationBinding: () => Promise<{ removed: boolean }>;
  getCurrentConversationBinding: () => Promise<PluginConversationBinding | null>;
};

export type PluginInteractiveDiscordHandlerResult = {
  handled?: boolean;
} | void;

export type PluginInteractiveDiscordHandlerContext = {
  channel: "discord";
  accountId: string;
  interactionId: string;
  conversationId: string;
  parentConversationId?: string;
  guildId?: string;
  senderId?: string;
  senderUsername?: string;
  auth: {
    isAuthorizedSender: boolean;
  };
  interaction: {
    kind: "button" | "select" | "modal";
    data: string;
    namespace: string;
    payload: string;
    messageId?: string;
    values?: string[];
    fields?: Array<{ id: string; name: string; values: string[] }>;
  };
  respond: {
    acknowledge: () => Promise<void>;
    reply: (params: { text: string; ephemeral?: boolean }) => Promise<void>;
    followUp: (params: { text: string; ephemeral?: boolean }) => Promise<void>;
    editMessage: (params: { text?: string; components?: ChannelStructuredComponents }) => Promise<void>;
    clearComponents: (params?: { text?: string }) => Promise<void>;
  };
  requestConversationBinding: (
    params?: PluginConversationBindingRequestParams,
  ) => Promise<PluginConversationBindingRequestResult>;
  detachConversationBinding: () => Promise<{ removed: boolean }>;
  getCurrentConversationBinding: () => Promise<PluginConversationBinding | null>;
};

export type PluginInteractiveSlackHandlerResult = {
  handled?: boolean;
} | void;

export type PluginInteractiveSlackHandlerContext = {
  channel: "slack";
  accountId: string;
  interactionId: string;
  conversationId: string;
  parentConversationId?: string;
  senderId?: string;
  senderUsername?: string;
  threadId?: string;
  auth: {
    isAuthorizedSender: boolean;
  };
  interaction: {
    kind: "button" | "select";
    data: string;
    namespace: string;
    payload: string;
    actionId: string;
    blockId?: string;
    messageTs?: string;
    threadTs?: string;
    value?: string;
    selectedValues?: string[];
    selectedLabels?: string[];
    triggerId?: string;
    responseUrl?: string;
  };
  respond: {
    acknowledge: () => Promise<void>;
    reply: (params: { text: string; responseType?: "ephemeral" | "in_channel" }) => Promise<void>;
    followUp: (params: { text: string; responseType?: "ephemeral" | "in_channel" }) => Promise<void>;
    editMessage: (params: { text?: string; blocks?: unknown[] }) => Promise<void>;
  };
  requestConversationBinding: (
    params?: PluginConversationBindingRequestParams,
  ) => Promise<PluginConversationBindingRequestResult>;
  detachConversationBinding: () => Promise<{ removed: boolean }>;
  getCurrentConversationBinding: () => Promise<PluginConversationBinding | null>;
};

export type PluginInteractiveTelegramHandlerRegistration = {
  channel: "telegram";
  namespace: string;
  handler: (
    ctx: PluginInteractiveTelegramHandlerContext,
  ) => Promise<PluginInteractiveTelegramHandlerResult> | PluginInteractiveTelegramHandlerResult;
};

export type PluginInteractiveDiscordHandlerRegistration = {
  channel: "discord";
  namespace: string;
  handler: (
    ctx: PluginInteractiveDiscordHandlerContext,
  ) => Promise<PluginInteractiveDiscordHandlerResult> | PluginInteractiveDiscordHandlerResult;
};

export type PluginInteractiveSlackHandlerRegistration = {
  channel: "slack";
  namespace: string;
  handler: (
    ctx: PluginInteractiveSlackHandlerContext,
  ) => Promise<PluginInteractiveSlackHandlerResult> | PluginInteractiveSlackHandlerResult;
};

export type PluginInteractiveHandlerRegistration =
  | PluginInteractiveTelegramHandlerRegistration
  | PluginInteractiveDiscordHandlerRegistration
  | PluginInteractiveSlackHandlerRegistration;

/**
 * A pressed interactive button normalized across channels that deliver presses
 * through the interactive dispatcher rather than as inbound messages.
 */
export type CoreButtonPress = {
  channel: string;
  /** The full pressed value (`<namespace>:<payload>`). */
  data: string;
  /** Namespace before the first colon. */
  namespace: string;
  /** Remainder after the first colon, or empty string. */
  payload: string;
  /** The conversation pressed in, named as the channel's inbound messages name it. */
  conversationId: string;
  accountId: string | undefined;
  senderId: string | undefined;
  isGroup: boolean;
  /** Tells the presser alone (callback answer or ephemeral reply) how a closed one ended. */
  notice?: (text: string) => Promise<void>;
  /** The longest answer the notice can show, when the channel caps it. */
  noticeAnswerLimit?: number;
  /**
   * Rewrites the pressed message as settled, buttons gone. Present only on
   * channels whose plain text edit leaves buttons or components live.
   */
  settle?: (text: string) => Promise<void>;
};

export type CoreButtonPressHandlerResult = {
  handled?: boolean;
} | void;

export type CoreButtonPressHandlerRegistration = {
  namespace: string;
  handler: (press: CoreButtonPress) => Promise<CoreButtonPressHandlerResult> | CoreButtonPressHandlerResult;
};

export type PlayerOnePluginHttpRouteAuth = "gateway" | "plugin";
export type PlayerOnePluginHttpRouteMatch = "exact" | "prefix";

export type PlayerOnePluginHttpRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<boolean | void> | boolean | void;

export type PlayerOnePluginHttpRouteParams = {
  path: string;
  handler: PlayerOnePluginHttpRouteHandler;
  auth: PlayerOnePluginHttpRouteAuth;
  match?: PlayerOnePluginHttpRouteMatch;
  replaceExisting?: boolean;
};

export type PlayerOnePluginCliContext = {
  program: Command;
  config: PlayerOneConfig;
  workspaceDir?: string;
  logger: PluginLogger;
};

export type PlayerOnePluginCliRegistrar = (ctx: PlayerOnePluginCliContext) => void | Promise<void>;

/** Context passed to long-lived plugin services. */
export type PlayerOnePluginServiceContext = {
  config: PlayerOneConfig;
  workspaceDir?: string;
  stateDir: string;
  logger: PluginLogger;
};

/** Background service registered by a plugin during `register(api)`. */
export type PlayerOnePluginService = {
  id: string;
  start: (ctx: PlayerOnePluginServiceContext) => void | Promise<void>;
  stop?: (ctx: PlayerOnePluginServiceContext) => void | Promise<void>;
};

/** Context passed to an operator-extension pre-listen boot task. */
export type PlayerOnePluginPreListenContext = {
  config: PlayerOneConfig;
  workspaceDir?: string;
  stateDir: string;
  logger: PluginLogger;
  signal: AbortSignal;
};

/**
 * Async boot task registered by a trusted operator extension during `register(api)`.
 * Runs after plugins load and before the gateway binds HTTP/WS listeners, starts
 * provider discovery, or accepts turns. Always bounded and fail-open.
 */
export type PlayerOnePluginPreListenTask = {
  id: string;
  /** Maximum wait before failing open (clamped to [100, 15_000] ms; default 10_000 ms). */
  timeoutMs?: number;
  /**
   * When true, owns host-app boot reconciliation so core skips its default pass
   * (kept on timeout so the task's own `finally` reconciles without racing core;
   * core falls back only if the task throws).
   */
  claimsHostAppReconcile?: boolean;
  /**
   * When true (the default), runs at most once per container process so in-process
   * SIGUSR1 reloads do not repeat boot waits while preserving `claimsHostAppReconcile`.
   */
  oncePerProcess?: boolean;
  run: (ctx: PlayerOnePluginPreListenContext) => void | Promise<void>;
};

export type PlayerOnePluginChannelRegistration = {
  plugin: ChannelPlugin;
};

/** Module-level plugin definition loaded from a native plugin entry file. */
export type PlayerOnePluginDefinition = {
  id?: string;
  name?: string;
  description?: string;
  version?: string;
  kind?: PluginKind;
  configSchema?: PlayerOnePluginConfigSchema;
  register?: (api: PlayerOnePluginApi) => void | Promise<void>;
  activate?: (api: PlayerOnePluginApi) => void | Promise<void>;
};

export type PlayerOnePluginModule = PlayerOnePluginDefinition | ((api: PlayerOnePluginApi) => void | Promise<void>);

export type PluginRegistrationMode = "full" | "setup-only" | "setup-runtime";

/** Main registration API injected into native plugin entry files. */
export type PlayerOnePluginApi = {
  id: string;
  name: string;
  version?: string;
  description?: string;
  source: string;
  rootDir?: string;
  registrationMode: PluginRegistrationMode;
  config: PlayerOneConfig;
  pluginConfig?: Record<string, unknown>;
  /**
   * In-process runtime helpers for trusted native plugins.
   *
   * This surface is broader than hooks. Prefer hooks for third-party
   * automation/integration unless you need native registry integration.
   */
  runtime: PluginRuntime;
  logger: PluginLogger;
  registerTool: (tool: AnyAgentTool | PlayerOnePluginToolFactory, opts?: PlayerOnePluginToolOptions) => void;
  registerHook: (events: string | string[], handler: InternalHookHandler, opts?: PlayerOnePluginHookOptions) => void;
  registerHttpRoute: (params: PlayerOnePluginHttpRouteParams) => void;
  /** Register a native messaging channel plugin (channel capability). */
  registerChannel: (registration: PlayerOnePluginChannelRegistration | ChannelPlugin) => void;
  registerGatewayMethod: (
    method: string,
    handler: GatewayRequestHandler,
    opts?: PlayerOnePluginGatewayMethodOptions,
  ) => void;
  registerCli: (registrar: PlayerOnePluginCliRegistrar, opts?: { commands?: string[] }) => void;
  registerService: (service: PlayerOnePluginService) => void;
  /**
   * Register an async pre-listen boot task that runs after plugins load and
   * before HTTP/WS listen, provider discovery, and turns (operator extensions only).
   */
  registerPreListenTask: (task: PlayerOnePluginPreListenTask) => void;
  /** Register a native model/provider plugin (text inference capability). */
  registerProvider: (provider: ProviderPlugin, opts?: ProviderRegistrationOptions) => void;
  /**
   * Attach connection modes and runtime hooks onto an existing provider id
   * (operator extensions only; `providerId` must be listed in manifest `providerAttachments`).
   */
  registerProviderAttachment: (attachment: ProviderConnectionAttachment) => void;
  /**
   * Register a managed OAuth connection client for built-in connection adapters
   * (operator extensions only; `client.id` must be listed in manifest `connectionClients`).
   */
  registerConnectionClient: (client: ConnectionClientRegistration) => void;
  /** Register a speech synthesis provider (speech capability). */
  registerSpeechProvider: (provider: SpeechProviderPlugin) => void;
  /** Register a media understanding provider (media understanding capability). */
  registerMediaUnderstandingProvider: (provider: MediaUnderstandingProviderPlugin) => void;
  /** Register an image generation provider (image generation capability). */
  registerImageGenerationProvider: (provider: ImageGenerationProviderPlugin) => void;
  /** Register a web search provider (web search capability). */
  registerWebSearchProvider: (provider: WebSearchProviderPlugin) => void;
  registerInteractiveHandler: (registration: PluginInteractiveHandlerRegistration) => void;
  onConversationBindingResolved: (
    handler: (event: PluginConversationBindingResolvedEvent) => void | Promise<void>,
  ) => void;
  /**
   * Register a custom command that bypasses the LLM agent.
   * Plugin commands are processed before built-in commands and before agent invocation.
   * Use this for simple state-toggling or status commands that don't need AI reasoning.
   */
  registerCommand: (command: PlayerOnePluginCommandDefinition) => void;
  /** Register a context engine implementation (exclusive slot — only one active at a time). */
  registerContextEngine: (id: string, factory: import("../context-engine/registry.js").ContextEngineFactory) => void;
  /** Register the system prompt section builder for this memory plugin (exclusive slot). */
  registerMemoryPromptSection: (builder: import("./memory-prompt-section.js").MemoryPromptSectionBuilder) => void;
  resolvePath: (input: string) => string;
  /** Register a lifecycle hook handler */
  on: <K extends PluginHookName>(hookName: K, handler: PluginHookHandlerMap[K], opts?: { priority?: number }) => void;
};

export type PluginOrigin = "bundled" | "global" | "workspace" | "config";

export type PluginFormat = "player-one" | "bundle";

export type PluginBundleFormat = "codex" | "claude" | "cursor";

export type PluginDiagnostic = {
  level: "warn" | "error";
  message: string;
  pluginId?: string;
  source?: string;
};

// ============================================================================
// Plugin Hooks
// ============================================================================

export type PluginHookName =
  | "before_model_resolve"
  | "before_prompt_build"
  | "before_agent_start"
  | "llm_input"
  | "llm_output"
  | "agent_end"
  | "before_compaction"
  | "after_compaction"
  | "before_reset"
  | "inbound_claim"
  | "message_received"
  | "message_sending"
  | "message_sent"
  | "before_tool_call"
  | "after_tool_call"
  | "tool_result_persist"
  | "before_message_write"
  | "session_start"
  | "session_end"
  | "subagent_spawning"
  | "subagent_delivery_target"
  | "subagent_spawned"
  | "subagent_ended"
  | "gateway_start"
  | "gateway_stop";

export const PLUGIN_HOOK_NAMES = [
  "before_model_resolve",
  "before_prompt_build",
  "before_agent_start",
  "llm_input",
  "llm_output",
  "agent_end",
  "before_compaction",
  "after_compaction",
  "before_reset",
  "inbound_claim",
  "message_received",
  "message_sending",
  "message_sent",
  "before_tool_call",
  "after_tool_call",
  "tool_result_persist",
  "before_message_write",
  "session_start",
  "session_end",
  "subagent_spawning",
  "subagent_delivery_target",
  "subagent_spawned",
  "subagent_ended",
  "gateway_start",
  "gateway_stop",
] as const satisfies readonly PluginHookName[];

type MissingPluginHookNames = Exclude<PluginHookName, (typeof PLUGIN_HOOK_NAMES)[number]>;
type AssertAllPluginHookNamesListed = MissingPluginHookNames extends never ? true : never;
const assertAllPluginHookNamesListed: AssertAllPluginHookNamesListed = true;
void assertAllPluginHookNamesListed;

const pluginHookNameSet = new Set<PluginHookName>(PLUGIN_HOOK_NAMES);

export const isPluginHookName = (hookName: unknown): hookName is PluginHookName =>
  typeof hookName === "string" && pluginHookNameSet.has(hookName as PluginHookName);

export const PROMPT_INJECTION_HOOK_NAMES = [
  "before_prompt_build",
  "before_agent_start",
] as const satisfies readonly PluginHookName[];

export type PromptInjectionHookName = (typeof PROMPT_INJECTION_HOOK_NAMES)[number];

const promptInjectionHookNameSet = new Set<PluginHookName>(PROMPT_INJECTION_HOOK_NAMES);

export const isPromptInjectionHookName = (hookName: PluginHookName): boolean =>
  promptInjectionHookNameSet.has(hookName);

// Agent context shared across agent hooks
export type PluginHookAgentContext = {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  messageProvider?: string;
  /** What initiated this agent run: "user", "heartbeat", "cron", or "memory". */
  trigger?: string;
  /** Channel identifier (e.g. "telegram", "discord", "whatsapp"). */
  channelId?: string;
  /**
   * A helper's parent chat, whether this is a phone call's turn and the run
   * the turn executes in, as the device tools receive them: the prompt build
   * asks the operator-device decider (`agents/tools/policy/operator-devices.ts`)
   * the same question they do, on the origin the run holds. The run's owner
   * verdict rides beside them for a voice turn.
   */
  senderIsOwner?: boolean;
  spawnedBy?: string;
  telephonyTurn?: boolean;
  runId?: string;
  /**
   * The kind of the input this run answers (`sessions/input-provenance.ts`):
   * `external_user` when a person sent it. The prompt build reads which
   * surface a helper's turn is on from it (`routing/turn-surface.ts`).
   */
  inputProvenanceKind?: string;
  /**
   * The typed system entry starting this turn (`sessions/system-entry.ts`),
   * present only when a turn is started by `inputSystemEntry` (for example
   * `"onboarding-kickoff"`). Absent on operator and normal turns.
   */
  inputSystemEntryType?: string;
};

// before_model_resolve hook
export type PluginHookBeforeModelResolveEvent = {
  /** User prompt for this run. No session messages are available yet in this phase. */
  prompt: string;
};

export type PluginHookBeforeModelResolveResult = {
  /** Override the model for this agent run: the model id, `<model>`. */
  modelOverride?: string;
  /** Override the provider for this agent run. E.g. "ollama" */
  providerOverride?: string;
};

// before_prompt_build hook
export type PluginHookBeforePromptBuildEvent = {
  prompt: string;
  /** Session messages prepared for this run. */
  messages: unknown[];
  /**
   * The same history as the transcript holds it, on the context phase only:
   * post-compaction, with typed system metadata (`playerOneSystem`) intact,
   * which `messages` no longer has once typed entries are converted into model
   * text. For deciding what a chat has already been told. Read-only.
   */
  transcriptMessages?: unknown[];
  /**
   * G1 patch (tiered-tools-visibility): which phase of the build this call
   * is for. Optional so legacy plugins keep working unchanged.
   *
   * - "tools"   = fires BEFORE effectiveTools is built. Plugins that want to
   *               subset the API tools array per turn return `tools.allow` or
   *               `tools.deny` here. `messages` is `[]` on this phase because
   *               the session manager has not loaded yet. Plugins that need
   *               full message history should branch on phase and return `{}`.
   * - "context" = fires at the original call site (before prompt submission)
   *               with full messages. Plugins computing prompt context from
   *               messages (e.g. image intent detection) should branch on
   *               phase here.
   * - undefined = legacy single-phase invocation. Plugins that don't care
   *               about the split see this and behave as before.
   */
  phase?: "tools" | "context";
};

/** One typed system entry `transcriptSystemEntries` asks the runner to write. */
export type PluginHookTranscriptSystemEntry = {
  type: SystemEntryType;
  text: string;
  rollupKey?: string;
  modelContextLimit?: number;
  data?: Record<string, unknown>;
  /** Names this entry; the runner scopes it to its run, so a retried attempt writes it once. */
  idempotencyKey: string;
};

export type PluginHookBeforePromptBuildResult = {
  systemPrompt?: string;
  prependContext?: string;
  /**
   * Prepended to the agent system prompt so providers can cache it (e.g. prompt caching).
   * Use for static plugin guidance instead of prependContext to avoid per-turn token cost.
   */
  prependSystemContext?: string;
  /**
   * Appended to the agent system prompt so providers can cache it (e.g. prompt caching).
   * Use for static plugin guidance instead of prependContext to avoid per-turn token cost.
   */
  appendSystemContext?: string;
  /**
   * Appended after runtime-owned standing guidance as the final system-prompt
   * section. Use only when ordering is part of the content contract.
   */
  appendFinalSystemContext?: string;
  /**
   * Per-turn context delivered after the turn's input instead of in the system
   * prompt, as a hidden `agent-turn-context` transcript entry written only when
   * its text changed since the copy the model last saw.
   *
   * Use this for anything whose VALUE changes between turns of one session --
   * live counters, status lines, anything recomputed per turn. In the system
   * prompt such text invalidates every message token behind it (Anthropic
   * caches tools -> system -> messages), which cost a live tenant $4.40 a turn
   * for a 41-character job-counter line. After the turn's input it costs only
   * its own tokens, once. A copy stays where it was sent and is never edited
   * (#888). Static text belongs in `appendFinalSystemContext`, where it is
   * cached. See `agents/pi-embedded-runner/trailing-model-context.ts`.
   */
  appendTrailingModelContext?: string;
  /**
   * The same, for per-turn context that quotes somebody or something: tab titles, names from a share, a flow's or a
   * chat's question, file names, a job's own files. It is a copy of its own in front of the other, and it always goes out
   * in the user role, where `appendTrailingModelContext` may go out in a system role.
   */
  appendTrailingQuotedContext?: string;
  /**
   * Typed system entries the runner writes into this chat's transcript before
   * the turn's own input, through the live session so the parent chain cannot
   * fork. For a durable fact the chat should read once, where it happened,
   * rather than on every call: persisted, so it sits in the cached history and
   * reads as the past, never as news after the newest message. Skipped when a
   * failed turn is resumed, since its first attempt already wrote them. The
   * Sidekick lines are the first user (`agents/prompt/sidekick-lines.ts`).
   */
  transcriptSystemEntries?: PluginHookTranscriptSystemEntry[];
  /**
   * G1 patch (tiered-tools-visibility): per-turn filter for the API tools array.
   * Applied after the existing per-agent allow/deny policy resolves but BEFORE
   * effectiveTools is built and handed to the SDK. Lets plugins subset the
   * surface area sent to the model on a given turn (e.g. session-scoped
   * promotion of tool schemas) without rewriting 1p.json.
   *
   * - allow: if present, intersect with the resolved tool list (anything not
   *          named here is dropped from the API tools field this turn).
   * - deny:  union into the resolved deny set (always wins over allow).
   *
   * Plugins should populate this on the "tools" phase of `before_prompt_build`.
   */
  tools?: {
    allow?: string[];
    deny?: string[];
  };
  /**
   * Tool-visibility INPUTS gathered by the plugin on the "tools" phase. The
   * DECISION (which names, in which order) is owned by the runtime:
   * `resolveTurnAllowList` in `agents/tools/policy/turn-allow-list.ts` is
   * called at the allow-order intersection site, and its output is combined
   * with any plain `tools` filters from other plugins under the same
   * intersection/union semantics. Prefer this over computing `tools.allow`
   * when the filter expresses per-agent tool visibility; `tools` remains for
   * plugins that genuinely add their own allow/deny clamps.
   */
  toolVisibilityInputs?: ToolVisibilityTurnInputs;
};

export const PLUGIN_PROMPT_MUTATION_RESULT_FIELDS = [
  "systemPrompt",
  "prependContext",
  "prependSystemContext",
  "appendSystemContext",
  "appendFinalSystemContext",
  "appendTrailingModelContext",
  "appendTrailingQuotedContext",
  "transcriptSystemEntries",
  "tools",
  "toolVisibilityInputs",
] as const satisfies readonly (keyof PluginHookBeforePromptBuildResult)[];

type MissingPluginPromptMutationResultFields = Exclude<
  keyof PluginHookBeforePromptBuildResult,
  (typeof PLUGIN_PROMPT_MUTATION_RESULT_FIELDS)[number]
>;
type AssertAllPluginPromptMutationResultFieldsListed = MissingPluginPromptMutationResultFields extends never
  ? true
  : never;
const assertAllPluginPromptMutationResultFieldsListed: AssertAllPluginPromptMutationResultFieldsListed = true;
void assertAllPluginPromptMutationResultFieldsListed;

// before_agent_start hook (legacy compatibility: combines both phases)
export type PluginHookBeforeAgentStartEvent = {
  prompt: string;
  /** Optional because legacy hook can run in pre-session phase. */
  messages?: unknown[];
};

export type PluginHookBeforeAgentStartResult = PluginHookBeforePromptBuildResult & PluginHookBeforeModelResolveResult;

export type PluginHookBeforeAgentStartOverrideResult = Omit<
  PluginHookBeforeAgentStartResult,
  keyof PluginHookBeforePromptBuildResult
>;

export const stripPromptMutationFieldsFromLegacyHookResult = (
  result: PluginHookBeforeAgentStartResult | void,
): PluginHookBeforeAgentStartOverrideResult | void => {
  if (!result || typeof result !== "object") {
    return result;
  }
  const remaining: Partial<PluginHookBeforeAgentStartResult> = { ...result };
  for (const field of PLUGIN_PROMPT_MUTATION_RESULT_FIELDS) {
    delete remaining[field];
  }
  return Object.keys(remaining).length > 0 ? (remaining as PluginHookBeforeAgentStartOverrideResult) : undefined;
};

// llm_input hook
export type PluginHookLlmInputEvent = {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  systemPrompt?: string;
  prompt: string;
  historyMessages: unknown[];
  imagesCount: number;
  /**
   * Tool definitions passed to the model for this call.
   * Includes core Player One tools, bundled MCP tools, bundled LSP tools, and
   * workspace plugin tools after provider-specific sanitisation (Google, etc.).
   * Shape matches the Pi SDK `Tool` union; typed as `unknown[]` to avoid
   * dragging the whole Pi type tree into the plugin contract.
   */
  tools?: unknown[];
};

// llm_output hook
export type PluginHookLlmOutputEvent = {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  assistantTexts: string[];
  lastAssistant?: unknown;
  /**
   * `usage` is the per-turn TOTAL accumulated across every model sub-call in
   * the agentic tool loop (`getUsageTotals()`). With prompt caching each
   * sub-call re-reports the cached prefix in `cacheRead`, so this SUM
   * over-counts the actual context size on a multi-call turn -- do NOT use it
   * as "current context window occupancy".
   */
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  /**
   * Outgoing prompt size of the FINAL sub-call only (`input + cacheRead +
   * cacheWrite` of `lastAssistant.usage`). Unlike `usage` this is the true
   * current context-window occupancy -- it does not re-count the cached prefix
   * across sub-calls. Consumers that gauge "how full is the window" (the
   * session-index `lastTurnPromptTokens` column, the context-usage gauge)
   * should use THIS, not `usage`. `undefined` when the final assistant message
   * carried no usage.
   */
  lastCallPromptTokens?: number;
  /** Real uncapped provider-surface context window for the active model. */
  contextWindowTokens?: number;
  /** True when the context window is an estimated default rather than a known limit. */
  contextWindowEstimated?: boolean;
  /** Player One-owned warning threshold for the active provider/model. */
  warningBoundaryTokens?: number;
  /** Player One-owned proactive compaction threshold for the active provider/model. */
  compactionTriggerTokens?: number;
  /** Present when the server owns compaction and suppresses the local warning/trigger. */
  suppression?: "openai_server";
  /**
   * Full usage of the FINAL sub-call only. The per-turn session-index columns
   * (`lastTurnInputTokens`/`lastTurnCacheReadTokens`/`lastTurnCacheWriteTokens`)
   * must come from this trio, not from the summed `usage` above, for the same
   * cached-prefix re-counting reason as `lastCallPromptTokens`.
   */
  lastCallUsage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
};

// agent_end hook
export type PluginHookAgentEndEvent = {
  messages: unknown[];
  success: boolean;
  error?: string;
  durationMs?: number;
  /** True for an aggregate event emitted only after every fallback candidate fails. */
  terminal?: boolean;
  /** Normalized terminal failure reason when the caller can classify it. */
  failureReason?: string;
  /** The request omitted its model and used the runtime's implicit model route. */
  implicitModel?: boolean;
};

// Compaction hooks
export type PluginHookBeforeCompactionEvent = {
  /** Total messages in the session before any truncation or compaction */
  messageCount: number;
  /** Messages being fed to the compaction LLM (after history-limit truncation) */
  compactingCount?: number;
  tokenCount?: number;
  messages?: unknown[];
  /** Path to the session JSONL transcript. All messages are already on disk
   *  before compaction starts, so plugins can read this file asynchronously
   *  and process in parallel with the compaction LLM call. */
  sessionFile?: string;
};

// before_reset hook: fired when a chat is reset (`sessions.reset`), before its transcript is archived
export type PluginHookBeforeResetEvent = {
  sessionFile?: string;
  messages?: unknown[];
  reason?: string;
};

export type PluginHookAfterCompactionEvent = {
  messageCount: number;
  tokenCount?: number;
  compactedCount: number;
  /** Path to the session JSONL transcript. All pre-compaction messages are
   *  preserved on disk, so plugins can read and process them asynchronously
   *  without blocking the compaction pipeline. */
  sessionFile?: string;
};

// Message context
export type PluginHookMessageContext = {
  channelId: string;
  accountId?: string;
  conversationId?: string;
};

export type PluginHookInboundClaimContext = PluginHookMessageContext & {
  parentConversationId?: string;
  senderId?: string;
  messageId?: string;
  /**
   * The chat this inbound will run in when nothing claims it: the channel
   * conversation's session key. The operator channel writes its "this reply
   * was passed on" line there, ahead of the turn.
   */
  sessionKey?: string;
};

export type PluginHookInboundClaimEvent = {
  content: string;
  /**
   * Sender's own message text without channel-prepended envelope headers or
   * quoted reply history (`MsgContext.PlainBody`), when `content` carries
   * those for agents or flow triggers.
   */
  plainBody?: string;
  body?: string;
  bodyForAgent?: string;
  transcript?: string;
  timestamp?: number;
  channel: string;
  accountId?: string;
  conversationId?: string;
  parentConversationId?: string;
  senderId?: string;
  senderName?: string;
  senderUsername?: string;
  threadId?: string | number;
  messageId?: string;
  isGroup: boolean;
  commandAuthorized?: boolean;
  wasMentioned?: boolean;
  /**
   * The channel could not verify that the sender is who the message claims
   * (`MsgContext.SenderIdentityUnverified`). Present only when true. A hook
   * that acts on who sent a message must not act on this one's sender.
   */
  senderIdentityUnverified?: true;
  /**
   * When true (`MsgContext.RequireNativeReplyForAnswer`), operator answer
   * matching must match a delivered message id (e.g. email `In-Reply-To` or
   * `References`) and never fall back to bare-sender sole-pending matching.
   */
  requireNativeReplyForAnswer?: true;
  metadata?: Record<string, unknown>;
};

export type PluginHookInboundClaimResult = {
  handled: boolean;
  /**
   * Whether the observer hooks (`message_received`, and the internal
   * message-received hook) still fire after this claim.
   *
   * A claim normally ends the inbound: nothing downstream of the claim step
   * runs, observers included. That is what a conversation lock wants -- the
   * flow that locked the chat has already consumed the message, and a second
   * delivery would run it twice. It is NOT what a flow claiming ownership of
   * an inbound wants: the v3 trigger dispatcher itself listens on
   * `message_received`, so a silent claim would suppress the very flow that
   * claimed. Such a hook returns `notifyObservers: true`, which keeps the
   * observer fan-out and drops only the agent turn.
   *
   * Absent or false is the historical behaviour and stays the default.
   */
  notifyObservers?: boolean;
};

// message_received hook
export type PluginHookMessageReceivedEvent = {
  from: string;
  content: string;
  timestamp?: number;
  metadata?: Record<string, unknown>;
};

// message_sending hook
export type PluginHookMessageSendingEvent = {
  to: string;
  content: string;
  metadata?: Record<string, unknown>;
};

export type PluginHookMessageSendingResult = {
  content?: string;
  cancel?: boolean;
};

// message_sent hook
export type PluginHookMessageSentEvent = {
  to: string;
  content: string;
  success: boolean;
  error?: string;
};

// Tool context
export type PluginHookToolContext = {
  agentId?: string;
  sessionKey?: string;
  /** Ephemeral session UUID, regenerated when the chat is reset. */
  sessionId?: string;
  /** Stable run identifier for this agent invocation. */
  runId?: string;
  toolName: string;
  /** Provider-specific tool call ID when available. */
  toolCallId?: string;
};

// before_tool_call hook
export type PluginHookBeforeToolCallEvent = {
  toolName: string;
  params: Record<string, unknown>;
  /** Stable run identifier for this agent invocation. */
  runId?: string;
  /** Provider-specific tool call ID when available. */
  toolCallId?: string;
};

export type PluginHookBeforeToolCallResult = {
  params?: Record<string, unknown>;
  block?: boolean;
  blockReason?: string;
};

// after_tool_call hook
export type PluginHookAfterToolCallEvent = {
  toolName: string;
  params: Record<string, unknown>;
  /** Stable run identifier for this agent invocation. */
  runId?: string;
  /** Provider-specific tool call ID when available. */
  toolCallId?: string;
  result?: unknown;
  error?: string;
  durationMs?: number;
};

// tool_result_persist hook
export type PluginHookToolResultPersistContext = {
  agentId?: string;
  sessionKey?: string;
  toolName?: string;
  toolCallId?: string;
};

export type PluginHookToolResultPersistEvent = {
  toolName?: string;
  toolCallId?: string;
  /**
   * The toolResult message about to be written to the session transcript.
   * Handlers may return a modified message (e.g. drop non-essential fields).
   */
  message: AgentMessage;
  /** True when the tool result was synthesized by a guard/repair step. */
  isSynthetic?: boolean;
};

export type PluginHookToolResultPersistResult = {
  message?: AgentMessage;
};

// before_message_write hook
export type PluginHookBeforeMessageWriteEvent = {
  message: AgentMessage;
  sessionKey?: string;
  agentId?: string;
};

export type PluginHookBeforeMessageWriteResult = {
  block?: boolean; // If true, message is NOT written to JSONL
  message?: AgentMessage; // Optional: modified message to write instead
};

// Session context
export type PluginHookSessionContext = {
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
};

// session_start hook
export type PluginHookSessionStartEvent = {
  sessionId: string;
  sessionKey?: string;
  resumedFrom?: string;
  /** Player One-owned session metadata version. Absent means a legacy session. */
  playerOneSessionVersion?: number;
};

// session_end hook
export type PluginHookSessionEndEvent = {
  sessionId: string;
  sessionKey?: string;
  messageCount: number;
  durationMs?: number;
};

// Subagent context
export type PluginHookSubagentContext = {
  runId?: string;
  childSessionKey?: string;
  requesterSessionKey?: string;
};

export type PluginHookSubagentTargetKind = "subagent" | "acp";

type PluginHookSubagentSpawnBase = {
  childSessionKey: string;
  agentId: string;
  label?: string;
  mode: "run" | "session";
  requester?: {
    channel?: string;
    accountId?: string;
    to?: string;
    threadId?: string | number;
  };
  threadRequested: boolean;
};

// subagent_spawning hook
export type PluginHookSubagentSpawningEvent = PluginHookSubagentSpawnBase;

export type PluginHookSubagentSpawningResult =
  | {
      status: "ok";
      threadBindingReady?: boolean;
    }
  | {
      status: "error";
      error: string;
    };

// subagent_delivery_target hook
export type PluginHookSubagentDeliveryTargetEvent = {
  childSessionKey: string;
  requesterSessionKey: string;
  requesterOrigin?: {
    channel?: string;
    accountId?: string;
    to?: string;
    threadId?: string | number;
  };
  childRunId?: string;
  spawnMode?: "run" | "session";
  expectsCompletionMessage: boolean;
};

export type PluginHookSubagentDeliveryTargetResult = {
  origin?: {
    channel?: string;
    accountId?: string;
    to?: string;
    threadId?: string | number;
  };
};

// subagent_spawned hook
export type PluginHookSubagentSpawnedEvent = PluginHookSubagentSpawnBase & {
  runId: string;
};

// subagent_ended hook
export type PluginHookSubagentEndedEvent = {
  targetSessionKey: string;
  targetKind: PluginHookSubagentTargetKind;
  reason: string;
  sendFarewell?: boolean;
  accountId?: string;
  runId?: string;
  endedAt?: number;
  outcome?: "ok" | "error" | "timeout" | "killed" | "reset" | "deleted";
  error?: string;
};

// Runtime context
export type PluginHookGatewayContext = {
  port?: number;
};

// gateway_start hook
export type PluginHookGatewayStartEvent = {
  port: number;
};

// gateway_stop hook
export type PluginHookGatewayStopEvent = {
  reason?: string;
};

// Hook handler types mapped by hook name
export type PluginHookHandlerMap = {
  before_model_resolve: (
    event: PluginHookBeforeModelResolveEvent,
    ctx: PluginHookAgentContext,
  ) => Promise<PluginHookBeforeModelResolveResult | void> | PluginHookBeforeModelResolveResult | void;
  before_prompt_build: (
    event: PluginHookBeforePromptBuildEvent,
    ctx: PluginHookAgentContext,
  ) => Promise<PluginHookBeforePromptBuildResult | void> | PluginHookBeforePromptBuildResult | void;
  before_agent_start: (
    event: PluginHookBeforeAgentStartEvent,
    ctx: PluginHookAgentContext,
  ) => Promise<PluginHookBeforeAgentStartResult | void> | PluginHookBeforeAgentStartResult | void;
  llm_input: (event: PluginHookLlmInputEvent, ctx: PluginHookAgentContext) => Promise<void> | void;
  llm_output: (event: PluginHookLlmOutputEvent, ctx: PluginHookAgentContext) => Promise<void> | void;
  agent_end: (event: PluginHookAgentEndEvent, ctx: PluginHookAgentContext) => Promise<void> | void;
  before_compaction: (event: PluginHookBeforeCompactionEvent, ctx: PluginHookAgentContext) => Promise<void> | void;
  after_compaction: (event: PluginHookAfterCompactionEvent, ctx: PluginHookAgentContext) => Promise<void> | void;
  before_reset: (event: PluginHookBeforeResetEvent, ctx: PluginHookAgentContext) => Promise<void> | void;
  inbound_claim: (
    event: PluginHookInboundClaimEvent,
    ctx: PluginHookInboundClaimContext,
  ) => Promise<PluginHookInboundClaimResult | void> | PluginHookInboundClaimResult | void;
  message_received: (event: PluginHookMessageReceivedEvent, ctx: PluginHookMessageContext) => Promise<void> | void;
  message_sending: (
    event: PluginHookMessageSendingEvent,
    ctx: PluginHookMessageContext,
  ) => Promise<PluginHookMessageSendingResult | void> | PluginHookMessageSendingResult | void;
  message_sent: (event: PluginHookMessageSentEvent, ctx: PluginHookMessageContext) => Promise<void> | void;
  before_tool_call: (
    event: PluginHookBeforeToolCallEvent,
    ctx: PluginHookToolContext,
  ) => Promise<PluginHookBeforeToolCallResult | void> | PluginHookBeforeToolCallResult | void;
  after_tool_call: (event: PluginHookAfterToolCallEvent, ctx: PluginHookToolContext) => Promise<void> | void;
  tool_result_persist: (
    event: PluginHookToolResultPersistEvent,
    ctx: PluginHookToolResultPersistContext,
  ) => PluginHookToolResultPersistResult | void;
  before_message_write: (
    event: PluginHookBeforeMessageWriteEvent,
    ctx: { agentId?: string; sessionKey?: string },
  ) => PluginHookBeforeMessageWriteResult | void;
  session_start: (event: PluginHookSessionStartEvent, ctx: PluginHookSessionContext) => Promise<void> | void;
  session_end: (event: PluginHookSessionEndEvent, ctx: PluginHookSessionContext) => Promise<void> | void;
  subagent_spawning: (
    event: PluginHookSubagentSpawningEvent,
    ctx: PluginHookSubagentContext,
  ) => Promise<PluginHookSubagentSpawningResult | void> | PluginHookSubagentSpawningResult | void;
  subagent_delivery_target: (
    event: PluginHookSubagentDeliveryTargetEvent,
    ctx: PluginHookSubagentContext,
  ) => Promise<PluginHookSubagentDeliveryTargetResult | void> | PluginHookSubagentDeliveryTargetResult | void;
  subagent_spawned: (event: PluginHookSubagentSpawnedEvent, ctx: PluginHookSubagentContext) => Promise<void> | void;
  subagent_ended: (event: PluginHookSubagentEndedEvent, ctx: PluginHookSubagentContext) => Promise<void> | void;
  gateway_start: (event: PluginHookGatewayStartEvent, ctx: PluginHookGatewayContext) => Promise<void> | void;
  gateway_stop: (event: PluginHookGatewayStopEvent, ctx: PluginHookGatewayContext) => Promise<void> | void;
};

export type PluginHookRegistration<K extends PluginHookName = PluginHookName> = {
  pluginId: string;
  pluginInstance?: import("./plugin-instance.js").PluginInstanceIdentity;
  hookName: K;
  handler: PluginHookHandlerMap[K];
  priority?: number;
  source: string;
};

export type PluginGatewayMethodScope = "operator.read" | "operator.write" | "operator.admin";

export type PlayerOnePluginGatewayMethodOptions = {
  scope?: PluginGatewayMethodScope;
};
