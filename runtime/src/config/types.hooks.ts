import type { SecretInput } from "./types.secrets.js";

export type HookMappingMatch = {
  path?: string;
  source?: string;
};

export type HookMappingTransform = {
  module: string;
  export?: string;
};

export type HookMappingConfig = {
  id?: string;
  match?: HookMappingMatch;
  /**
   * `wake` enqueues a system event, `agent` runs an isolated agent turn, and
   * `notify` delivers a rendered message straight to a channel with NO agent turn
   * and NO flow -- the lightweight "POST here, message me" binding (gap G8). A
   * `notify` mapping renders `messageTemplate` (or `textTemplate`) against the
   * payload and sends it to `channel`/`to`/`accountId`.
   */
  action?: "wake" | "agent" | "notify";
  wakeMode?: "now" | "next-sentry";
  name?: string;
  /** Route this hook to a specific agent (unknown ids fall back to the default agent). */
  agentId?: string;
  /** Optional Project ID to file this hook's ingress session in (must be a Project the target agent belongs to). */
  projectId?: string;
  sessionKey?: string;
  messageTemplate?: string;
  textTemplate?: string;
  deliver?: boolean;
  /** DANGEROUS: Disable external content safety wrapping for this hook. */
  allowUnsafeExternalContent?: boolean;
  channel?:
    | "last"
    | "whatsapp"
    | "telegram"
    | "discord"
    | "irc"
    | "googlechat"
    | "slack"
    | "signal"
    | "imessage"
    | "msteams";
  to?: string;
  /** Channel account id for delivery (multi-account setups); used by `notify` mappings. */
  accountId?: string;
  /** Override model for this hook (provider/model or alias). */
  model?: string;
  thinking?: string;
  timeoutSeconds?: number;
  transform?: HookMappingTransform;
};

export type HooksGmailTailscaleMode = "off" | "serve" | "funnel";

export type HooksGmailConfig = {
  account?: string;
  label?: string;
  topic?: string;
  subscription?: string;
  pushToken?: string;
  hookUrl?: string;
  includeBody?: boolean;
  maxBytes?: number;
  renewEveryMinutes?: number;
  /** DANGEROUS: Disable external content safety wrapping for Gmail hooks. */
  allowUnsafeExternalContent?: boolean;
  serve?: {
    bind?: string;
    port?: number;
    path?: string;
  };
  tailscale?: {
    mode?: HooksGmailTailscaleMode;
    path?: string;
    /** Optional tailscale serve/funnel target (port, host:port, or full URL). */
    target?: string;
  };
  /** Optional model override for Gmail hook processing (provider/model or alias). */
  model?: string;
  /** Optional thinking level override for Gmail hook processing. */
  thinking?: "off" | "minimal" | "low" | "medium" | "high";
};

export type InternalHookHandlerConfig = {
  /** Event key to listen for (e.g., 'command:new', 'message:received', 'message:transcribed', 'session:start') */
  event: string;
  /** Path to handler module (workspace-relative) */
  module: string;
  /** Export name from module (default: 'default') */
  export?: string;
};

export type HookConfig = {
  enabled?: boolean;
  env?: Record<string, string>;
  [key: string]: unknown;
};

export type HookInstallRecord = InstallRecordBase & {
  hooks?: string[];
};

export type InternalHooksConfig = {
  /** Enable hooks system */
  enabled?: boolean;
  /** Legacy: List of internal hook handlers to register (still supported) */
  handlers?: InternalHookHandlerConfig[];
  /** Per-hook configuration overrides */
  entries?: Record<string, HookConfig>;
  /** Load configuration */
  load?: {
    /** Additional hook directories to scan */
    extraDirs?: string[];
  };
  /** Install records for hook packs or hooks */
  installs?: Record<string, HookInstallRecord>;
};

export type HooksIngressRateLimitConfig = {
  /** Max requests per fixed window per client IP, and per endpoint name for unverified traffic (default: 120). */
  maxRequests?: number;
  /** Fixed rate-limit window duration in milliseconds (default: 60000). */
  windowMs?: number;
  /** Max concurrent in-flight requests per client IP across `/webhooks/` (default: 4). */
  maxInFlightPerIp?: number;
  /** Max concurrent in-flight requests per endpoint name (default: 8). */
  maxInFlightPerEndpoint?: number;
  /** Max total concurrent in-flight requests across `/webhooks/` (default: 32). */
  maxInFlightGlobal?: number;
  /** Max milliseconds to wait while reading an inbound `/webhooks/` request body (default: 5000). */
  bodyReadTimeoutMs?: number;
};

export type HooksConfig = {
  enabled?: boolean;
  path?: string;
  token?: SecretInput;
  /**
   * Default session key used for hook agent runs when no request/mapping session key is used.
   * If omitted, Player One generates `hook:<uuid>` per request.
   */
  defaultSessionKey?: string;
  /**
   * Allow `sessionKey` from external `/hooks/agent` request payloads.
   * Default: false.
   */
  allowRequestSessionKey?: boolean;
  /**
   * Optional allowlist for explicit session keys (request + mapping). Example: ["hook:"].
   * Empty/omitted means no prefix restriction.
   */
  allowedSessionKeyPrefixes?: string[];
  /**
   * Restrict explicit hook `agentId` routing to these agent ids.
   * Omit or include `*` to allow any agent. Set `[]` to deny all explicit `agentId` routing.
   */
  allowedAgentIds?: string[];
  maxBodyBytes?: number;
  /** Operator-configurable rate and concurrency caps for `/webhooks/` ingress. */
  ingressRateLimit?: HooksIngressRateLimitConfig;
  presets?: string[];
  transformsDir?: string;
  mappings?: HookMappingConfig[];
  gmail?: HooksGmailConfig;
  /** Internal agent event hooks */
  internal?: InternalHooksConfig;
};
import type { InstallRecordBase } from "./types.installs.js";
