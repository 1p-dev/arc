import type { ChatType } from "../channels/chat-type.js";
import type { AgentDefaultsConfig } from "./types.agent-defaults.js";
import type { AgentModelConfig, AgentSandboxConfig } from "./types.agents-shared.js";
import type { HumanDelayConfig, IdentityConfig } from "./types.base.js";
import type { GroupChatConfig } from "./types.messages.js";
import type { AgentToolsConfig } from "./types.tools.js";

export type AgentRuntimeAcpConfig = {
  /** ACP harness adapter id (for example codex, claude). */
  agent?: string;
  /** Optional ACP backend override for this agent runtime. */
  backend?: string;
  /** Optional ACP session mode override. */
  mode?: "persistent" | "oneshot";
  /** Optional runtime working directory override. */
  cwd?: string;
};

/**
 * How this agent's turns are executed. The vocabulary and the resource posture
 * that follows from it are owned by `canon/agent-execution-kind.ts`.
 */
export type AgentRuntimeConfig =
  | {
      type: "embedded";
    }
  | {
      type: "acp";
      acp?: AgentRuntimeAcpConfig;
    }
  | {
      /** Imported from another instance over A2A. A dispatch identity, never a local resource principal. */
      type: "a2a";
    };

export type AgentBindingMatch = {
  channel: string;
  accountId?: string;
  peer?: { kind: ChatType; id: string };
  guildId?: string;
  teamId?: string;
  /** Discord role IDs used for role-based routing. */
  roles?: string[];
};

export type AgentRouteBinding = {
  /** Missing type is interpreted as route for backward compatibility. */
  type?: "route";
  agentId: string;
  comment?: string;
  /**
   * Project that sessions created by this route are filed under. Optional so
   * bindings written before the field existed stay valid; absent behaves as the
   * default Project, which is where an unstamped session already resolved to.
   */
  projectId?: string;
  match: AgentBindingMatch;
};

export type AgentAcpBinding = {
  type: "acp";
  agentId: string;
  comment?: string;
  match: AgentBindingMatch;
  acp?: {
    mode?: "persistent" | "oneshot";
    label?: string;
    cwd?: string;
    backend?: string;
  };
};

/**
 * Pins one session's outbound destination. Unlike a route binding, which matches
 * inbound traffic and selects an agent, this names where a specific chat delivers
 * to. It exists so an operator can state a destination explicitly: mutable
 * last-recipient metadata cannot, because it only records whoever wrote most
 * recently and a shared session could send one sender's reply to another (#437).
 */
export type AgentDeliveryBinding = {
  type: "delivery";
  /** Store key of the session this destination belongs to. */
  sessionKey: string;
  comment?: string;
  destination: {
    channel: string;
    accountId?: string;
    /** Provider recipient, in the channel's own outbound target vocabulary. */
    to: string;
    threadId?: string | number;
  };
};

export type AgentBinding = AgentRouteBinding | AgentAcpBinding | AgentDeliveryBinding;

export type AgentConfig = {
  id: string;
  default?: boolean;
  /**
   * An imported A2A agent's name: the copy of the other side's share card. Not
   * read for a local agent, whose name lives on its contact card
   * (`agents/agent-name.ts`, operator ruling 2026-10-27); one an older build
   * wrote stays on disk for a rollback.
   */
  name?: string;
  workspace?: string;
  agentDir?: string;
  model?: AgentModelConfig;
  /** Optional per-agent default thinking level (overrides agents.defaults.thinkingDefault). */
  thinkingDefault?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive";
  /** Optional per-agent default reasoning visibility. */
  reasoningDefault?: "on" | "off" | "stream";
  /** Optional per-agent default for fast mode. */
  fastModeDefault?: boolean;
  /** Optional allowlist of skills for this agent (omit = all skills; empty = none). */
  skills?: string[];
  /** Human-like delay between block replies for this agent. */
  humanDelay?: HumanDelayConfig;
  /** Optional per-agent sentry overrides. */
  sentry?: AgentDefaultsConfig["sentry"];
  identity?: IdentityConfig;
  groupChat?: GroupChatConfig;
  subagents?: {
    /** Allow spawning sub-agents under other agent ids. Use "*" to allow any. */
    allowAgents?: string[];
    /** Per-agent default model for spawned sub-agents (string or {primary,fallbacks}). */
    model?: AgentModelConfig;
  };
  /**
   * Canonical `:subagent:` session keys this agent may relay outside turns to via team chat
   * (overrides `agents.defaults.outsideRelayTargets`; non-subagent entries are ignored).
   */
  outsideRelayTargets?: string[];
  /**
   * Operator-named webhook endpoint IDs (`whk_...`) or hook mapping IDs whose relays to an
   * approved `outsideRelayTargets` session wake the target with its own operator rights (T-1210).
   */
  trustedRelayHooks?: string[];
  /** Optional per-agent sandbox overrides. */
  sandbox?: AgentSandboxConfig;
  /** Optional per-agent stream params (e.g. cacheRetention, temperature). */
  params?: Record<string, unknown>;
  tools?: AgentToolsConfig;
  /** Optional runtime descriptor for this agent. */
  runtime?: AgentRuntimeConfig;
};

export type AgentsConfig = {
  defaults?: AgentDefaultsConfig;
  list?: AgentConfig[];
};
