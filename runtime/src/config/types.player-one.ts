import type { AcpConfig } from "./types.acp.js";
import type { AgentBinding, AgentsConfig } from "./types.agents.js";
import type { ApprovalsConfig } from "./types.approvals.js";
import type { ArcConfig } from "./types.arc.js";
import type { AuthConfig } from "./types.auth.js";
import type { DiagnosticsConfig, LoggingConfig, SessionConfig, WebConfig } from "./types.base.js";
import type { BrowserConfig } from "./types.browser.js";
import type { ChannelsConfig } from "./types.channels.js";
import type { CliConfig } from "./types.cli.js";
import type { CronConfig } from "./types.cron.js";
import type { CanvasHostConfig, DiscoveryConfig, GatewayConfig, TalkConfig } from "./types.gateway.js";
import type { HooksConfig } from "./types.hooks.js";
import type { McpConfig } from "./types.mcp.js";
import type { MemoryConfig } from "./types.memory.js";
import type { AudioConfig, BroadcastConfig, CommandsConfig, MessagesConfig } from "./types.messages.js";
import type { ModelsConfig } from "./types.models.js";
import type { NodeHostConfig } from "./types.node-host.js";
import type { PluginsConfig } from "./types.plugins.js";
import type { SecretsConfig } from "./types.secrets.js";
import type { SignedRequestsConfig } from "./types.signed-requests.js";
import type { SkillsConfig } from "./types.skills.js";
import type { ToolsConfig } from "./types.tools.js";

export type PlayerOneConfig = {
  meta?: {
    /** Last Player One version that wrote this config. */
    lastTouchedVersion?: string;
    /** ISO timestamp when this config was last written. */
    lastTouchedAt?: string;
  };
  auth?: AuthConfig;
  acp?: AcpConfig;
  env?: {
    /** Opt-in: import missing secrets from a login shell environment (exec `$SHELL -l -c 'env -0'`). */
    shellEnv?: {
      enabled?: boolean;
      /** Timeout for the login shell exec (ms). Default: 15000. */
      timeoutMs?: number;
    };
    /** Inline env vars to apply when not already present in the process env. */
    vars?: Record<string, string>;
    /** Sugar: allow env vars directly under env (string values only). */
    [key: string]: string | Record<string, string> | { enabled?: boolean; timeoutMs?: number } | undefined;
  };
  wizard?: {
    lastRunAt?: string;
    lastRunVersion?: string;
    lastRunCommit?: string;
    lastRunCommand?: string;
    lastRunMode?: "local" | "remote";
  };
  diagnostics?: DiagnosticsConfig;
  logging?: LoggingConfig;
  cli?: CliConfig;
  update?: {
    /** Self-hosted Arc version update preference ("auto", "notify", or "off"). Unset until the owner chooses. */
    arc?: "auto" | "notify" | "off";
    /** Model list update preference ("auto", "notify", or "off"). Defaults to "auto" when unset (unless locked off by env). */
    models?: "auto" | "notify" | "off";
    /** ISO-8601 timestamp recorded when the owner first answered the update prompt. */
    choiceSetAt?: string;
    /** Legacy npm-era channel setting: accepted as an ignored no-op so existing 1p.json files still validate. */
    channel?: "stable" | "beta" | "dev";
    /** Legacy npm-era startup check setting: accepted as an ignored no-op. */
    checkOnStart?: boolean;
    /** Legacy npm-era auto-update block: accepted as an ignored no-op. */
    auto?: {
      /** Legacy no-op. Default: false. */
      enabled?: boolean;
      /** Legacy no-op. Default: 6. */
      stableDelayHours?: number;
      /** Legacy no-op. Default: 12. */
      stableJitterHours?: number;
      /** Legacy no-op. Default: 1 hour. */
      betaCheckIntervalHours?: number;
    };
  };
  browser?: BrowserConfig;
  ui?: {
    /** Accent color for Player One UI chrome (hex). */
    seamColor?: string;
    /**
     * Origins allowed to frame the compact presentation route
     * (`/chat/...?presentation=compact`). Empty (the default) keeps
     * `frame-ancestors 'none'` for every Control UI response.
     */
    frameAncestors?: string[];
    assistant?: {
      /** Assistant display name for UI surfaces. */
      name?: string;
      /** Assistant avatar (emoji, short text, or image URL/data URI). */
      avatar?: string;
    };
  };
  secrets?: SecretsConfig;
  skills?: SkillsConfig;
  plugins?: PluginsConfig;
  models?: ModelsConfig;
  nodeHost?: NodeHostConfig;
  agents?: AgentsConfig;
  tools?: ToolsConfig;
  bindings?: AgentBinding[];
  broadcast?: BroadcastConfig;
  audio?: AudioConfig;
  media?: {
    /** Preserve original uploaded filenames when storing inbound media. */
    preserveFilenames?: boolean;
    /** Optional retention window for persisted inbound media cleanup. */
    ttlHours?: number;
  };
  messages?: MessagesConfig;
  commands?: CommandsConfig;
  approvals?: ApprovalsConfig;
  session?: SessionConfig;
  web?: WebConfig;
  channels?: ChannelsConfig;
  cron?: CronConfig;
  hooks?: HooksConfig;
  discovery?: DiscoveryConfig;
  canvasHost?: CanvasHostConfig;
  talk?: TalkConfig;
  gateway?: GatewayConfig;
  memory?: MemoryConfig;
  mcp?: McpConfig;
  signedRequests?: SignedRequestsConfig;
  arc?: ArcConfig;
  workspaces?: {
    // Additional relative folder or path patterns skipped by the workspace file
    // watcher (e.g. "arc-repos", "**/arc/arc-repos", or
    // "websites-workspace-00000000/arc/arc-repos"). Skips synced repo mirrors
    // or bulk generated folders inside workspaces without spending watch budget
    // or firing spurious change storms.
    watchIgnore?: string[];
  };
};

export type ConfigValidationIssue = {
  path: string;
  message: string;
  allowedValues?: string[];
  allowedValuesHiddenCount?: number;
};

export type LegacyConfigIssue = {
  path: string;
  message: string;
};

export type ConfigFileSnapshot = {
  path: string;
  exists: boolean;
  raw: string | null;
  parsed: unknown;
  /**
   * Config after $include resolution and ${ENV} substitution, but BEFORE runtime
   * defaults are applied. Use this for config set/unset operations to avoid
   * leaking runtime defaults into the written config file.
   */
  resolved: PlayerOneConfig;
  valid: boolean;
  config: PlayerOneConfig;
  hash?: string;
  issues: ConfigValidationIssue[];
  warnings: ConfigValidationIssue[];
  legacyIssues: LegacyConfigIssue[];
  /**
   * Boot-only graceful degradation. When the runtime boot read sanitizes an
   * otherwise schema-invalid config -- stripping the offending paths so the
   * runtime can start degraded instead of crash-looping -- `sanitized` is true
   * and `droppedPaths` lists the config paths that were removed. Unset on the
   * strict read paths: write validation never sanitizes.
   */
  sanitized?: boolean;
  droppedPaths?: string[];
};
