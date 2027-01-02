import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import {
  resolveEffectiveToolPolicy,
  resolveGroupToolPolicy,
  resolveSubagentToolPolicy,
} from "../agents/pi-tools.policy.js";
import { createPlayerOneTools } from "../agents/player-one-tools.js";
import { isToolReachableBySandboxAgent } from "../agents/sandbox/reachability.js";
import { isAuthorizedSessionAgent } from "../agents/session-agent-authority.js";
import { isToolAllowedByPolicyName } from "../agents/tool-policy-match.js";
import { applyToolPolicyPipeline, buildDefaultToolPolicyPipelineSteps } from "../agents/tool-policy-pipeline.js";
import { normalizeToolName } from "../agents/tool-policy-shared.js";
import {
  applyOwnerOnlyToolPolicy,
  collectExplicitAllowlist,
  mergeAlsoAllowPolicy,
  resolveToolProfilePolicy,
} from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { allowlistFromConfig } from "../agents/tools/policy/allowlist.js";
import type { OperatorDeviceTurn } from "../agents/tools/policy/operator-devices.js";
import { operatorToolsGrantedInRun } from "../agents/tools/policy/operator-tool-grant.js";
import { readHeldRunTurnUseContext } from "../agents/turn-origin.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logWarn } from "../logger.js";
import { dropToolsTakingOperatorNames } from "../plugins/operator-extensions/tool-names.js";
import { dropPluginToolsShadowingCore } from "../plugins/tool-shadowing.js";
import { getPluginToolMeta } from "../plugins/tools.js";
import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { classifySessionKeyShape, isSubagentSessionKey } from "../routing/session-key.js";
import { DEFAULT_GATEWAY_HTTP_TOOL_DENY } from "../security/dangerous-tools.js";
import type { TeamChatCausalChain } from "../sessions/team-chat.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import type { GatewayMessageChannel } from "../utils/message-channel.js";
import { loadSessionEntry } from "./session-utils.js";

/**
 * THE DOOR an agent's own tools are served through outside one of its runs:
 * `POST /tools/invoke` (`tools-invoke-http.ts`) and a coding harness's session
 * MCP (`mcp-server/tools/session-agent-tools.ts`). One builder, so the two
 * surfaces meet the same guards in the same order and cannot drift:
 *
 * 1. a session key shaped like an agent's that does not parse is refused, not
 *    run as main;
 * 2. Engram's tools are refused (only a coordinator-owned sleep session runs them);
 * 3. Vault administration is refused, and the Vault tool to a sandboxed or
 *    passthrough caller;
 * 4. a session whose agent is not registered, or whose ACP runtime is gone;
 * 5. a tool a sandboxed agent cannot reach (fail closed, read from the jail);
 * 6. then the policy pipeline over `createPlayerOneTools`, the operator-tool
 *    grant, and the HTTP deny list (`DEFAULT_GATEWAY_HTTP_TOOL_DENY`, which
 *    `gateway.tools.allow` may lift and `gateway.tools.deny` extends).
 *
 * Checks 3 and 5 are about one tool. Given `toolName` (the HTTP route), they
 * refuse that name before the list is built, so a caller naming a tool it was
 * never shown is denied with the boundary's own reason; without it (the MCP
 * listing), they filter the list.
 *
 * Two inputs only the MCP door sets: `deny`, names never served whatever any
 * allow says (contract 7's list), and `clampToAgentAllowlist`, which applies
 * the per-agent allowlist reader (`allowlist.ts`) as a ceiling, so an agent
 * with no `agents.list` entry is served nothing. `/tools/invoke` sets neither
 * and is unchanged.
 */

export type AgentToolDoorRefusal = {
  ok: false;
  status: number;
  error: { type: string; message: string };
};

export type AgentToolDoorInput = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  /** The one tool the caller means to call; see the header. */
  toolName?: string;
  messageChannel?: GatewayMessageChannel;
  accountId?: string;
  agentTo?: string;
  agentThreadId?: string;
  /** Names never served through this door, whatever any allow says. */
  deny?: readonly string[];
  /** Apply the per-agent allowlist reader as a ceiling (the MCP door). */
  clampToAgentAllowlist?: boolean;
  /** Raw media payloads for `nodes` invoke: an HTTP caller reads the tool output directly. */
  allowMediaInvokeCommands?: boolean;
  /** The turn the tools act in, when the door knows one (an ACP turn's recorded origin). */
  turn?: {
    runId?: string;
    operatorDeviceTurn?: OperatorDeviceTurn;
    sandboxed?: boolean;
    senderIsOwner?: boolean;
    /** The exchange the turn answers, so a send it makes is the next hop of it. */
    teamChatChain?: TeamChatCausalChain;
    /**
     * The turn the session holds when no run is held here, for the accounts a key may be handed (T-1207): the MCP
     * door's own harness session (`sessionTurnUseContext`), never a claim from the request.
     */
    useContext?: TurnUseContext;
  };
};

export type AgentToolDoor = { ok: true; agentId: string | undefined; tools: AnyAgentTool[] } | AgentToolDoorRefusal;

const VAULT_TOOL_NAME = "oc_vault";
const VAULT_MANAGE_TOOL_NAME = "oc_vault_manage";

function refusal(status: number, type: string, message: string): AgentToolDoorRefusal {
  return { ok: false, status, error: { type, message } };
}

/**
 * Operator-written tool names from `gateway.tools.allow` / `.deny`, in the one
 * form tool names are compared in (`normalizeToolName`: trimmed, lower case,
 * `oc_` dropped, a renamed tool's old name folded to its new one; #158).
 * Non-strings are dropped rather than coerced, so a malformed config entry
 * cannot become the empty string and match nothing (or, worse, everything).
 */
function normalizeConfiguredToolNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => (typeof entry === "string" && entry.trim() ? [normalizeToolName(entry)] : []));
}

function isHardExcludedVaultCaller(cfg: PlayerOneConfig, agentId: string): boolean {
  if (agentId === "passthrough") {
    return true;
  }
  const defaultAgentId = resolveDefaultAgentId(cfg);
  const agentConfig = resolveAgentConfig(cfg, agentId);
  const mode = agentConfig?.sandbox?.mode ?? cfg.agents?.defaults?.sandbox?.mode ?? "off";
  if (mode === "off") {
    return false;
  }
  if (mode === "non-main") {
    return agentId !== defaultAgentId;
  }
  return true;
}

/** The boundaries that belong to one tool name: checks 3 and 5. */
function toolNameRefusal(
  cfg: PlayerOneConfig,
  agentId: string | undefined,
  toolName: string,
): AgentToolDoorRefusal | null {
  const normalized = normalizeToolName(toolName);
  // Operator-only Vault administration is never agent-invokable, including by
  // the default agent or through a stale explicit allowlist. The authenticated
  // operator UI uses its own internal route and context.
  if (normalized === normalizeToolName(VAULT_MANAGE_TOOL_NAME)) {
    return refusal(403, "vault_boundary", "Vault administration is available only through the operator UI");
  }
  // The ordinary Vault tool carries a hard role boundary independent of
  // configurable tool policy. A stale or wildcard allowlist must never expose
  // secure-item metadata to a sandbox or passthrough caller.
  if (
    normalized === normalizeToolName(VAULT_TOOL_NAME) &&
    isHardExcludedVaultCaller(cfg, agentId ?? resolveDefaultAgentId(cfg))
  ) {
    return refusal(403, "vault_boundary", "Vault tool is not available to this caller");
  }
  return null;
}

function sandboxRefusal(toolName: string): AgentToolDoorRefusal {
  return refusal(403, "sandbox_boundary", `Tool '${toolName}' is not reachable from a sandboxed agent`);
}

/**
 * Opens the door for one session: its guards, then its tools. A tool factory that asks whether its provider serves
 * (firecrawl, tavily) asks it for the turn the door's run holds (T-1207), else for an unknown turn.
 */
export function openAgentToolDoor(input: AgentToolDoorInput): AgentToolDoor {
  const turn = readHeldRunTurnUseContext(input.turn?.runId) ?? input.turn?.useContext;
  return turn ? runInTurnUseScope(turn, () => openDoorInTurn(input)) : openDoorInTurn(input);
}

function openDoorInTurn(input: AgentToolDoorInput): AgentToolDoor {
  const { cfg, sessionKey, toolName } = input;
  const policy = resolveEffectiveToolPolicy({ config: cfg, sessionKey });
  const { agentId } = policy;

  // Unresolvable agent session -> fail closed. A session key shaped like an agent
  // key but unparseable (`malformed_agent`) collapses to the trusted "main"
  // agentId via resolveAgentIdFromSessionKey, which would SKIP the jail boundary
  // below (main is not sandboxed). We cannot attribute the call to the agent it
  // claimed to be, so deny it rather than run it as main. (`legacy_or_alias` and a
  // well-formed `agent:` key both resolve honestly and are handled by the gate.)
  if (classifySessionKeyShape(sessionKey) === "malformed_agent") {
    return refusal(403, "sandbox_boundary", "Unresolved agent session; tool call denied");
  }
  // Engram tools are valid only inside coordinator-launched embedded runs. A
  // caller-supplied session key shaped as Engram's would let it impersonate an
  // active sleep session and mutate its target or settle its run.
  if (agentId === ENGRAM_AGENT_ID) {
    return refusal(
      403,
      "reserved_agent_boundary",
      "Engram tools can only run inside a coordinator-owned sleep session",
    );
  }
  if (toolName) {
    const named = toolNameRefusal(cfg, agentId, toolName);
    if (named) {
      return named;
    }
  }
  const authorityEntry = loadSessionEntry(sessionKey).entry;
  if (!isAuthorizedSessionAgent({ cfg, sessionKey, entry: authorityEntry })) {
    return refusal(403, "agent_boundary", "Session agent is not registered or its ACP runtime is unavailable");
  }
  // Sandbox tool boundary (call-time, FAIL-CLOSED) -- enforced BEFORE tool-list
  // assembly so it holds independent of list filtering: even a prompt-injected
  // jailed agent that NAMES a tool it was never shown is denied. The reachability
  // predicate is the single source of truth shared with the plugin's tool-verify
  // (player-one/plugin-sdk/sandbox); it reads the persisted jail allowlist directly
  // and denies by default (never the permissive DEFAULT_TOOL_ALLOW). Returns true
  // for non-sandboxed agents, so this only fires for jailed callers. See
  // private-repo/1p/plans/agent-forge-v2/sections/04-sandboxed-agent-track.md.
  if (toolName && !isToolReachableBySandboxAgent(cfg, agentId, toolName)) {
    return sandboxRefusal(toolName);
  }
  const tools = buildDoorTools(input, policy);
  // Always apply the per-name boundaries to the built tools too, even when
  // `toolName` was checked up front: a caller may name an alias (such as
  // `browser` for `oc_browser`), so the boundaries must hold on the tool
  // that really runs as well as on the spelling requested.
  const reachable = tools.filter(
    (tool) => !toolNameRefusal(cfg, agentId, tool.name) && isToolReachableBySandboxAgent(cfg, agentId, tool.name),
  );
  return { ok: true, agentId, tools: reachable };
}

type EffectivePolicy = ReturnType<typeof resolveEffectiveToolPolicy>;

/** Check 6: the policy pipeline over the agent's standalone tool set, then the door's deny lists. */
function buildDoorTools(input: AgentToolDoorInput, policy: EffectivePolicy): AnyAgentTool[] {
  const { cfg, sessionKey } = input;
  const { agentId, globalPolicy, globalProviderPolicy, agentPolicy, agentProviderPolicy, profile, providerProfile } =
    policy;
  const profilePolicy = resolveToolProfilePolicy(profile);
  const providerProfilePolicy = resolveToolProfilePolicy(providerProfile);
  const profilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(profilePolicy, policy.profileAlsoAllow);
  const providerProfilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(
    providerProfilePolicy,
    policy.providerProfileAlsoAllow,
  );
  const groupPolicy = resolveGroupToolPolicy({
    config: cfg,
    sessionKey,
    messageProvider: input.messageChannel,
    accountId: input.accountId ?? null,
  });
  const subagentPolicy = isSubagentSessionKey(sessionKey) ? resolveSubagentToolPolicy(cfg) : undefined;

  // Bind the CALLING agent's workspace and auth scope: without them
  // createPlayerOneTools falls through to the runtime's cwd and the main
  // auth store, so every workspace-scoped tool (save_memory agent-scope,
  // workspace-local skill/notes resolution, workspace_write_file, ...) would act
  // on the wrong tree, and provider selection (image_generate) would report
  // "not connected" for a provider the agent connected. When agentId is
  // unresolved the key is a main/default session: the default agent's.
  const ownerAgentId = agentId ?? resolveDefaultAgentId(cfg);
  const builtTools = createPlayerOneTools({
    workspaceDir: resolveAgentWorkspaceDir(cfg, ownerAgentId),
    agentDir: resolveAgentDir(cfg, ownerAgentId),
    agentSessionKey: sessionKey,
    agentChannel: input.messageChannel,
    agentAccountId: input.accountId,
    agentTo: input.agentTo,
    agentThreadId: input.agentThreadId,
    allowGatewaySubagentBinding: true,
    allowMediaInvokeCommands: input.allowMediaInvokeCommands,
    config: cfg,
    pluginToolAllowlist: collectExplicitAllowlist([
      profilePolicy,
      providerProfilePolicy,
      globalPolicy,
      globalProviderPolicy,
      agentPolicy,
      agentProviderPolicy,
      groupPolicy,
      subagentPolicy,
    ]),
    ...(input.turn?.runId ? { runId: input.turn.runId } : {}),
    ...(input.turn?.operatorDeviceTurn ? { operatorDeviceTurn: input.turn.operatorDeviceTurn } : {}),
    ...(input.turn?.sandboxed !== undefined ? { sandboxed: input.turn.sandboxed } : {}),
    ...(input.turn?.senderIsOwner !== undefined ? { senderIsOwner: input.turn.senderIsOwner } : {}),
    ...(input.turn?.teamChatChain ? { teamChatChain: input.turn.teamChatChain } : {}),
  });
  // Core names stay the core's (#74) and operator tool names their claimant's,
  // here as in a run (agents/pi-tools.ts).
  // A caller the door knows is not the owner (a harness's session MCP) loses
  // the owner-only tools as a run's non-owner sender does; `/tools/invoke`
  // states no turn and keeps them, as it always has.
  const notOwner = input.turn?.senderIsOwner === false;
  const named = dropToolsTakingOperatorNames(dropPluginToolsShadowingCore(builtTools));
  const allTools = notOwner ? applyOwnerOnlyToolPolicy(named, false) : named;

  // The operator-tool grant joins the profile step here as it does in a run
  // (agents/pi-tools.ts), so this door and the allowlist reader agree. A
  // jailed caller is refused per name, and the grant reads the jail itself too.
  const agentEntry = agentId ? resolveAgentConfig(cfg, agentId) : undefined;
  const operatorToolGrant = operatorToolsGrantedInRun({
    tools: allTools,
    toolMeta: getPluginToolMeta,
    entry: agentEntry ? { id: agentId, sandbox: agentEntry.sandbox, tools: agentEntry.tools } : null,
  });

  const subagentFiltered = applyToolPolicyPipeline({
    tools: allTools,
    toolMeta: (tool) => getPluginToolMeta(tool),
    warn: logWarn,
    steps: [
      ...buildDefaultToolPolicyPipelineSteps({
        profilePolicy: mergeAlsoAllowPolicy(profilePolicyWithAlsoAllow, operatorToolGrant),
        profile,
        providerProfilePolicy: providerProfilePolicyWithAlsoAllow,
        providerProfile,
        globalPolicy,
        globalProviderPolicy,
        agentPolicy,
        agentProviderPolicy,
        groupPolicy,
        agentId,
      }),
      { policy: subagentPolicy, label: "subagent tools.allow" },
    ],
    // Without a stated non-owner turn this door applies no owner-only filter,
    // so an owner-only name absent here is absent for some other reason and
    // must not be blamed on the sender.
    ownerOnlyToolsDropped: notOwner,
    // A harness's session MCP is never the owner and builds its tools at every
    // request, so it says nothing about the owner-only names it never gets.
    ownerOnlyExpected: notOwner,
  });
  return withoutDeniedNames(input, ownerAgentId, subagentFiltered);
}

/**
 * The HTTP deny list, which applies to every session through this door, then
 * the door's own fixed list and the agent's allowlist ceiling when asked for.
 *
 * Operator entries are trimmed and compared case-insensitively. Tool names
 * are lower case, so an entry written as "Cron" or " cron" could never equal
 * one: the allow entry silently failed to re-enable the tool, and a DENY
 * entry silently failed to deny it, which is the direction that costs
 * something. The security audit normalises this same field (`security/audit.ts`),
 * so the two surfaces agree about what the operator's config says.
 *
 * Both sides are compared as the policy names a tool (`normalizeToolName`): the
 * runtime registers core tools as `oc_<name>`, so a raw comparison let
 * `oc_sessions_spawn` and `oc_sessions_send` past a deny of `sessions_spawn`
 * and `sessions_send` (#158 for `/tools/invoke`, security review of
 * arc/ha-int M5 for the harness session's own deny list, which takes the same
 * function).
 */
function withoutDeniedNames(input: AgentToolDoorInput, agentId: string, tools: AnyAgentTool[]): AnyAgentTool[] {
  const gatewayToolsCfg = input.cfg.gateway?.tools;
  const gatewayToolsAllow = new Set(normalizeConfiguredToolNames(gatewayToolsCfg?.allow));
  const defaultGatewayDeny: string[] = DEFAULT_GATEWAY_HTTP_TOOL_DENY.map(normalizeToolName).filter(
    (name) => !gatewayToolsAllow.has(name),
  );
  const denied = new Set([
    ...defaultGatewayDeny,
    ...normalizeConfiguredToolNames(gatewayToolsCfg?.deny),
    ...(input.deny ?? []).map(normalizeToolName),
  ]);
  const underCeiling = agentAllowlistCeiling(input, agentId);
  return tools.filter((tool) => !denied.has(normalizeToolName(tool.name)) && underCeiling(tool.name));
}

/**
 * The per-agent allowlist as a ceiling, when asked for: a name it holds, by
 * the same glob and group matching the policy pipeline uses (`*`,
 * `group:...`). An empty allowlist (no `agents.list` entry, `deny: ["*"]`)
 * admits nothing; a readable config with no policy for the agent (null) is
 * unclamped, as everywhere else the reader is asked.
 */
function agentAllowlistCeiling(input: AgentToolDoorInput, agentId: string): (name: string) => boolean {
  if (!input.clampToAgentAllowlist) {
    return () => true;
  }
  const ceiling = allowlistFromConfig(input.cfg, agentId);
  if (ceiling === null) {
    return () => true;
  }
  if (ceiling.size === 0) {
    return () => false;
  }
  const policy = { allow: [...ceiling] };
  return (name) => isToolAllowedByPolicyName(name, policy);
}
