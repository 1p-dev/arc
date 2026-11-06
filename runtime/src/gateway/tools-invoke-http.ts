import type { IncomingMessage, ServerResponse } from "node:http";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { runBeforeToolCallHook } from "../agents/pi-tools.before-tool-call.js";
import { resolveToolLoopDetectionConfig } from "../agents/pi-tools.js";
import {
  resolveEffectiveToolPolicy,
  resolveGroupToolPolicy,
  resolveSubagentToolPolicy,
} from "../agents/pi-tools.policy.js";
import { createPlayerOneTools } from "../agents/player-one-tools.js";
import { isToolReachableBySandboxAgent } from "../agents/sandbox/reachability.js";
import { isAuthorizedSessionAgent } from "../agents/session-agent-authority.js";
import { applyToolPolicyPipeline, buildDefaultToolPolicyPipelineSteps } from "../agents/tool-policy-pipeline.js";
import { collectExplicitAllowlist, mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "../agents/tool-policy.js";
import { ToolInputError } from "../agents/tools/common.js";
import { TOOLS_CODING } from "../agents/tools/policy/agent-tool-groups.js";
import { operatorToolsGrantedInRun } from "../agents/tools/policy/operator-tool-grant.js";
import { readLegacyRefsInToolArguments } from "../agents/tools/tool-arguments.js";
import {
  ACCOUNT_ID_HEADER,
  MESSAGE_CHANNEL_HEADER,
  MESSAGE_TO_HEADER,
  THREAD_ID_HEADER,
  readWireHeader,
} from "../canon/wire-headers.js";
import { loadConfig } from "../config/config.js";
import { resolveMainSessionKey } from "../config/sessions.js";
import { logWarn } from "../logger.js";
import { isTestDefaultMemorySlotDisabled } from "../plugins/config-state.js";
import { dropToolsTakingOperatorNames } from "../plugins/operator-extensions/tool-names.js";
import { getPluginToolMeta } from "../plugins/tools.js";
import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { classifySessionKeyShape, isAcpSessionKey, isSubagentSessionKey } from "../routing/session-key.js";
import { DEFAULT_GATEWAY_HTTP_TOOL_DENY } from "../security/dangerous-tools.js";
import { isWellFormedSessionKey } from "../sessions/session-key-utils.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
import {
  readJsonBodyOrError,
  sendGatewayAuthFailure,
  sendInvalidRequest,
  sendJson,
  sendMethodNotAllowed,
} from "./http-common.js";
import { getBearerToken, wireHeaderReader } from "./http-utils.js";
import { loadSessionEntry } from "./session-utils.js";

const DEFAULT_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Why a name this route does not have is missing.
 *
 * This route builds `createPlayerOneTools` and nothing else. The coding tools are
 * built one layer up, by `createPlayerOneCodingTools` in the agent run, around that
 * run's workspace root, sandbox, approval channel and abort signal -- none of
 * which a single HTTP request has. So they are absent here by construction,
 * not by policy, and "Tool not available: exec" said neither.
 *
 * It reads as a bug from the caller's side, because the tool policy DOES list
 * exec for the agent: the 0.3.202 shakedown had `tools_list` reporting exec in
 * `effective.forceLoaded` on the very session whose `/tools/invoke` call was
 * refused, and other tools working on that same surface. A policy answer is
 * "the agent may load this in a turn", which is a different question from "is
 * it on this surface". The refusal now says which question it answered.
 *
 * `pi-tools.coding-tools-are-run-only.test.ts` keeps the claim true.
 */
function unavailableToolMessage(toolName: string): string {
  if (!TOOLS_CODING.includes(toolName)) {
    return `Tool not available: ${toolName}`;
  }
  return (
    `${toolName} runs only inside an agent turn, so POST /tools/invoke cannot reach it. ` +
    `The coding tools (${TOOLS_CODING.join(", ")}) are built by the run, around its workspace, ` +
    "sandbox and approval channel; this route builds the standalone tool set only. " +
    "Send the work as a turn instead (chat.send). A tools_list entry is a policy answer -- the " +
    "agent may load it in a turn -- and not availability on this surface."
  );
}

/**
 * Operator-written tool names from `gateway.tools.allow` / `.deny`, normalised
 * for comparison against real tool names. Non-strings are dropped rather than
 * coerced, so a malformed config entry cannot become the empty string and
 * match nothing (or, worse, everything).
 */
function normalizeConfiguredToolNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => (typeof entry === "string" && entry.trim() ? [entry.trim().toLowerCase()] : []));
}

const MEMORY_TOOL_NAMES = new Set(["memory_search", "memory_get"]);
const VAULT_TOOL_NAME = "oc_vault";
const VAULT_MANAGE_TOOL_NAME = "oc_vault_manage";

type ToolsInvokeBody = {
  tool?: unknown;
  action?: unknown;
  args?: unknown;
  sessionKey?: unknown;
  dryRun?: unknown;
};

function resolveSessionKeyFromBody(body: ToolsInvokeBody): string | undefined {
  if (typeof body.sessionKey === "string" && body.sessionKey.trim()) {
    return body.sessionKey.trim();
  }
  return undefined;
}

/**
 * The shapes `/tools/invoke` accepts for `sessionKey`, and a sentence naming
 * the field for anything else. Accepted: the alias `main` (and none at all,
 * which means the same), `global` (what `resolveMainSessionKey` itself answers
 * under `session.scope: "global"`), and a well-formed agent session key,
 * `agent:<id>:<session>` with no empty segment. An agent-shaped key that does
 * not parse (`agent:sbx`) is not refused here: the sandbox gate below owns it
 * and denies it as unattributable, which is a different finding.
 */
function describeUnacceptedSessionKey(rawSessionKey: string | undefined): string | null {
  if (!rawSessionKey || rawSessionKey === "main" || rawSessionKey === "global") {
    return null;
  }
  const shape = classifySessionKeyShape(rawSessionKey);
  if (shape === "malformed_agent" || (shape === "agent" && isWellFormedSessionKey(rawSessionKey))) {
    return null;
  }
  return `sessionKey must be "main" or an agent session key of the form agent:<id>:<session>; got ${JSON.stringify(rawSessionKey.slice(0, 80))}`;
}

function resolveMemoryToolDisableReasons(cfg: ReturnType<typeof loadConfig>): string[] {
  if (!process.env.VITEST) {
    return [];
  }
  const reasons: string[] = [];
  const plugins = cfg.plugins;
  const slotRaw = plugins?.slots?.memory;
  const slotDisabled = slotRaw === null || (typeof slotRaw === "string" && slotRaw.trim().toLowerCase() === "none");
  const pluginsDisabled = plugins?.enabled === false;
  const defaultDisabled = isTestDefaultMemorySlotDisabled(cfg);

  if (pluginsDisabled) {
    reasons.push("plugins.enabled=false");
  }
  if (slotDisabled) {
    reasons.push(slotRaw === null ? "plugins.slots.memory=null" : 'plugins.slots.memory="none"');
  }
  if (!pluginsDisabled && !slotDisabled && defaultDisabled) {
    reasons.push("memory plugin disabled by test default");
  }
  return reasons;
}

function isHardExcludedVaultCaller(cfg: ReturnType<typeof loadConfig>, agentId: string): boolean {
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

function mergeActionIntoArgsIfSupported(params: {
  toolSchema: unknown;
  action: string | undefined;
  args: Record<string, unknown>;
}): Record<string, unknown> {
  const { toolSchema, action, args } = params;
  if (!action) {
    return args;
  }
  if (args.action !== undefined) {
    return args;
  }
  // TypeBox schemas are plain objects; many tools define an `action` property.
  const schemaObj = toolSchema as { properties?: Record<string, unknown> } | null;
  const hasAction = Boolean(
    schemaObj && typeof schemaObj === "object" && schemaObj.properties && "action" in schemaObj.properties,
  );
  if (!hasAction) {
    return args;
  }
  return { ...args, action };
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message || String(err);
  }
  if (typeof err === "string") {
    return err;
  }
  return String(err);
}

/**
 * Required arguments the caller did not supply, by the tool's own schema.
 *
 * The agent-facing dispatch path validates against `parameters`; this loopback
 * path did not, so the same tool had two contracts depending on how it was
 * called. A missing field reached the handler as `undefined` and surfaced as an
 * opaque "tool execution failed" — naming neither the tool, nor the field, nor
 * the fact that a required parameter was missing — plus whatever partial state
 * the handler managed before it threw (#638).
 *
 * Only `required` is enforced, and only for arguments that are absent. These
 * schemas set no `additionalProperties`, so an unknown EXTRA property is
 * deliberately accepted and ignored (#629); that is a separate question and is
 * untouched here. A field present but of the wrong type is likewise the
 * handler's business, not this check's.
 */
function missingRequiredToolArgs(toolSchema: unknown, args: Record<string, unknown>): string[] {
  if (!toolSchema || typeof toolSchema !== "object" || Array.isArray(toolSchema)) {
    return [];
  }
  const required = (toolSchema as { required?: unknown }).required;
  if (!Array.isArray(required)) {
    return [];
  }
  return required.filter((name): name is string => typeof name === "string" && args[name] === undefined);
}

function resolveToolInputErrorStatus(err: unknown): number | null {
  if (err instanceof ToolInputError) {
    const status = (err as { status?: unknown }).status;
    return typeof status === "number" ? status : 400;
  }
  if (typeof err !== "object" || err === null || !("name" in err)) {
    return null;
  }
  const name = (err as { name?: unknown }).name;
  if (name !== "ToolInputError" && name !== "ToolAuthorizationError") {
    return null;
  }
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number") {
    return status;
  }
  return name === "ToolAuthorizationError" ? 403 : 400;
}

export async function handleToolsInvokeHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    auth: ResolvedGatewayAuth;
    maxBodyBytes?: number;
    trustedProxies?: string[];
    allowRealIpFallback?: boolean;
    rateLimiter?: AuthRateLimiter;
  },
): Promise<boolean> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (url.pathname !== "/tools/invoke") {
    return false;
  }

  if (req.method !== "POST") {
    sendMethodNotAllowed(res, "POST");
    return true;
  }

  const cfg = loadConfig();
  const token = getBearerToken(req);
  const authResult = await authorizeHttpGatewayConnect({
    auth: opts.auth,
    connectAuth: token ? { token, password: token } : null,
    req,
    trustedProxies: opts.trustedProxies ?? cfg.gateway?.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
  });
  if (!authResult.ok) {
    sendGatewayAuthFailure(res, authResult);
    return true;
  }

  const bodyUnknown = await readJsonBodyOrError(req, res, opts.maxBodyBytes ?? DEFAULT_BODY_BYTES);
  if (bodyUnknown === undefined) {
    return true;
  }
  const body = (bodyUnknown ?? {}) as ToolsInvokeBody;

  const toolName = typeof body.tool === "string" ? body.tool.trim() : "";
  if (!toolName) {
    sendInvalidRequest(res, "tools.invoke requires body.tool");
    return true;
  }

  if (process.env.VITEST && MEMORY_TOOL_NAMES.has(toolName)) {
    const reasons = resolveMemoryToolDisableReasons(cfg);
    if (reasons.length > 0) {
      const suffix = reasons.length > 0 ? ` (${reasons.join(", ")})` : "";
      sendJson(res, 400, {
        ok: false,
        error: {
          type: "invalid_request",
          message:
            `memory tools are disabled in tests${suffix}. ` +
            'Enable by setting plugins.slots.memory="memory-core" (and ensure plugins.enabled is not false).',
        },
      });
      return true;
    }
  }

  const action = typeof body.action === "string" ? body.action.trim() : undefined;

  // The input travels as `args`. A body that carries `arguments` and no `args`
  // used to run the tool with an empty input and no word about it.
  if (body.args === undefined && (body as Record<string, unknown>).arguments !== undefined) {
    sendInvalidRequest(res, "tools.invoke takes the tool's input as body.args; body.arguments is not read");
    return true;
  }
  const argsRaw = body.args;
  const args =
    argsRaw && typeof argsRaw === "object" && !Array.isArray(argsRaw) ? (argsRaw as Record<string, unknown>) : {};

  const rawSessionKey = resolveSessionKeyFromBody(body);
  // The key is the caller's claim of WHO is calling, and everything below
  // (the policy, the sandbox and agent boundaries, the project the tool acts
  // in) reads it. A string that names no session at all (`/chat/abc`, the
  // 0.3.230 adversarial read) used to fall through as `legacy_or_alias`,
  // resolve to the default agent and run the tool as main. Refuse it here, by
  // name, before anything resolves it.
  const sessionKeyRefusal = describeUnacceptedSessionKey(rawSessionKey);
  if (sessionKeyRefusal) {
    sendJson(res, 400, {
      ok: false,
      error: { type: "invalid_request", field: "sessionKey", message: sessionKeyRefusal },
    });
    return true;
  }
  const sessionKey = !rawSessionKey || rawSessionKey === "main" ? resolveMainSessionKey(cfg) : rawSessionKey;

  // Resolve message channel/account hints (optional headers) for policy
  // inheritance. Names come from `canon/wire-headers`.
  const readHeader = wireHeaderReader(req);
  const messageChannel = normalizeMessageChannel(readWireHeader(readHeader, MESSAGE_CHANNEL_HEADER) ?? "");
  const accountId = readWireHeader(readHeader, ACCOUNT_ID_HEADER);
  const agentTo = readWireHeader(readHeader, MESSAGE_TO_HEADER);
  const agentThreadId = readWireHeader(readHeader, THREAD_ID_HEADER);

  const {
    agentId,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    profile,
    providerProfile,
    profileAlsoAllow,
    providerProfileAlsoAllow,
  } = resolveEffectiveToolPolicy({ config: cfg, sessionKey });

  // Unresolvable agent session -> fail closed. A session key shaped like an agent
  // key but unparseable (`malformed_agent`) collapses to the trusted "main"
  // agentId via resolveAgentIdFromSessionKey, which would SKIP the jail boundary
  // below (main is not sandboxed). We cannot attribute the call to the agent it
  // claimed to be, so deny it rather than run it as main. (`legacy_or_alias` and a
  // well-formed `agent:` key both resolve honestly and are handled by the gate.)
  if (classifySessionKeyShape(sessionKey) === "malformed_agent") {
    sendJson(res, 403, {
      ok: false,
      error: {
        type: "sandbox_boundary",
        message: "Unresolved agent session; tool call denied",
      },
    });
    return true;
  }

  // Engram tools are valid only inside coordinator-launched embedded runs.
  // `/tools/invoke` accepts a caller-supplied session key, so allowing an
  // Engram-shaped key here would let an authenticated HTTP caller impersonate
  // an active sleep session and mutate its target or settle its run.
  if (agentId === ENGRAM_AGENT_ID) {
    sendJson(res, 403, {
      ok: false,
      error: {
        type: "reserved_agent_boundary",
        message: "Engram tools can only run inside a coordinator-owned sleep session",
      },
    });
    return true;
  }
  // Operator-only Vault administration is never agent-invokable, including by
  // the default agent or through a stale explicit allowlist. The authenticated
  // operator UI uses its own internal route and context.
  if (toolName === VAULT_MANAGE_TOOL_NAME) {
    sendJson(res, 403, {
      ok: false,
      error: {
        type: "vault_boundary",
        message: "Vault administration is available only through the operator UI",
      },
    });
    return true;
  }

  // The ordinary Vault tool carries a hard role boundary independent of
  // configurable tool policy. A stale or wildcard allowlist must never expose
  // secure-item metadata to a sandbox or passthrough caller.
  if (toolName === VAULT_TOOL_NAME) {
    const vaultAgentId = agentId ?? resolveDefaultAgentId(cfg);
    if (isHardExcludedVaultCaller(cfg, vaultAgentId)) {
      sendJson(res, 403, {
        ok: false,
        error: {
          type: "vault_boundary",
          message: "Vault tool is not available to this caller",
        },
      });
      return true;
    }
  }

  const authorityEntry = isAcpSessionKey(sessionKey) ? loadSessionEntry(sessionKey).entry : undefined;
  if (!isAuthorizedSessionAgent({ cfg, sessionKey, entry: authorityEntry })) {
    sendJson(res, 403, {
      ok: false,
      error: {
        type: "agent_boundary",
        message: "Session agent is not registered or its ACP runtime is unavailable",
      },
    });
    return true;
  }

  // Sandbox tool boundary (call-time, FAIL-CLOSED) -- enforced BEFORE tool-list
  // assembly so it holds independent of list filtering: even a prompt-injected
  // jailed agent that NAMES a tool it was never shown is denied. The reachability
  // predicate is the single source of truth shared with the plugin's tool-verify
  // (player-one/plugin-sdk/sandbox); it reads the persisted jail allowlist directly
  // and denies by default (never the permissive DEFAULT_TOOL_ALLOW). Returns true
  // for non-sandboxed agents, so this only fires for jailed callers. See
  // private-repo/1p/plans/agent-forge-v2/sections/04-sandboxed-agent-track.md.
  if (!isToolReachableBySandboxAgent(cfg, agentId, toolName)) {
    sendJson(res, 403, {
      ok: false,
      error: {
        type: "sandbox_boundary",
        message: `Tool '${toolName}' is not reachable from a sandboxed agent`,
      },
    });
    return true;
  }

  const profilePolicy = resolveToolProfilePolicy(profile);
  const providerProfilePolicy = resolveToolProfilePolicy(providerProfile);

  const profilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(profilePolicy, profileAlsoAllow);
  const providerProfilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(providerProfilePolicy, providerProfileAlsoAllow);
  const groupPolicy = resolveGroupToolPolicy({
    config: cfg,
    sessionKey,
    messageProvider: messageChannel ?? undefined,
    accountId: accountId ?? null,
  });
  const subagentPolicy = isSubagentSessionKey(sessionKey) ? resolveSubagentToolPolicy(cfg) : undefined;

  // Build tool list (core + plugin tools). Bind the CALLING agent's workspace:
  // resolveEffectiveToolPolicy already resolved `agentId` from sessionKey, but
  // without an explicit workspaceDir createPlayerOneTools falls through to
  // resolveWorkspaceRoot(undefined) === process.cwd() (the runtime's cwd), so
  // every workspace-scoped tool (save_memory agent-scope, workspace-local
  // skill/notes resolution, workspace_write_file, ...) would operate on the
  // wrong tree regardless of which agent the caller named. Use the runtime's
  // canonical agentId->workspace resolver, the same one the memory managers and
  // run path use. When agentId is unresolved the sessionKey is a main/default
  // session, so fall back to the default agent's workspace (matching how the
  // sandbox gate above treats an absent agentId as the default).
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId ?? resolveDefaultAgentId(cfg));
  // Bind the calling agent's auth scope too: without agentDir, tools that
  // consult auth profiles (image_generate provider selection, image/pdf tools)
  // cannot see providers connected via the `providers` tool -- generation
  // would still resolve the key from the main store, but selection and
  // action="list" would falsely report "needs key configuration" (or return a
  // false "no provider has a key" result) on this HTTP path.
  const agentDir = resolveAgentDir(cfg, agentId ?? resolveDefaultAgentId(cfg));

  const builtTools = createPlayerOneTools({
    workspaceDir,
    agentDir,
    agentSessionKey: sessionKey,
    agentChannel: messageChannel ?? undefined,
    agentAccountId: accountId,
    agentTo,
    agentThreadId,
    allowGatewaySubagentBinding: true,
    // HTTP callers consume tool output directly; preserve raw media invoke payloads.
    allowMediaInvokeCommands: true,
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
  });
  // An operator tool's name is its claimant's here as in a run (agents/pi-tools.ts).
  const allTools = dropToolsTakingOperatorNames(builtTools);

  // The operator-tool grant joins the profile step here as it does in a run
  // (agents/pi-tools.ts), so this route and the allowlist reader agree. A
  // jailed caller was refused above, and the grant reads the jail itself too.
  const agentEntry = agentId ? resolveAgentConfig(cfg, agentId) : undefined;
  const operatorToolGrant = operatorToolsGrantedInRun({
    tools: allTools,
    toolMeta: getPluginToolMeta,
    entry: agentEntry ? { id: agentId, sandbox: agentEntry.sandbox, tools: agentEntry.tools } : null,
  });

  const subagentFiltered = applyToolPolicyPipeline({
    // oxlint-disable-next-line typescript/no-explicit-any
    tools: allTools as any,
    // oxlint-disable-next-line typescript/no-explicit-any
    toolMeta: (tool) => getPluginToolMeta(tool as any),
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
    // This route never applies the owner-only filter, so an owner-only name
    // absent here is absent for some other reason and must not be blamed on
    // the sender.
    ownerOnlyToolsDropped: false,
  });

  // Runtime HTTP-specific deny list — applies to ALL sessions via HTTP.
  //
  // Operator entries are trimmed and compared case-insensitively. Tool names
  // are lower case, so an entry written as "Cron" or " cron" could never equal
  // one: the allow entry silently failed to re-enable the tool, and a DENY
  // entry silently failed to deny it, which is the direction that costs
  // something. The security audit already normalised this same field
  // (`security/audit.ts`), so the two surfaces disagreed about what the
  // operator's config said — the audit warned about a re-enabled dangerous tool
  // that enforcement was still denying.
  const gatewayToolsCfg = cfg.gateway?.tools;
  const gatewayToolsAllow = new Set(normalizeConfiguredToolNames(gatewayToolsCfg?.allow));
  const defaultGatewayDeny: string[] = DEFAULT_GATEWAY_HTTP_TOOL_DENY.filter((name) => !gatewayToolsAllow.has(name));
  const gatewayDenyNames = defaultGatewayDeny.concat(normalizeConfiguredToolNames(gatewayToolsCfg?.deny));
  const gatewayDenySet = new Set(gatewayDenyNames);
  const gatewayFiltered = subagentFiltered.filter((t) => !gatewayDenySet.has(t.name.trim().toLowerCase()));

  const tool = gatewayFiltered.find((t) => t.name === toolName);
  if (!tool) {
    sendJson(res, 404, {
      ok: false,
      error: { type: "not_found", message: unavailableToolMessage(toolName) },
    });
    return true;
  }

  try {
    const toolCallId = `http-${Date.now()}`;
    // A caller's stored body (a script, a scheduled job) may carry a vault or
    // connection ref under a pre-rename provider; it is read as the agent
    // path reads it (`readLegacyRefsInToolArguments`).
    const toolArgs = readLegacyRefsInToolArguments(
      toolName,
      mergeActionIntoArgsIfSupported({
        // oxlint-disable-next-line typescript/no-explicit-any
        toolSchema: (tool as any).parameters,
        action,
        args,
      }),
    ) as Record<string, unknown>;
    // Enforce the schema's own contract before the handler can see a hole in it.
    const missingRequired = missingRequiredToolArgs(
      // oxlint-disable-next-line typescript/no-explicit-any
      (tool as any).parameters,
      toolArgs,
    );
    if (missingRequired.length > 0) {
      sendJson(res, 400, {
        ok: false,
        error: {
          type: "tool_error",
          message:
            `${toolName}: missing required ` +
            `${missingRequired.length === 1 ? "parameter" : "parameters"}: ` +
            missingRequired.join(", "),
        },
      });
      return true;
    }
    const hookResult = await runBeforeToolCallHook({
      toolName,
      params: toolArgs,
      toolCallId,
      ctx: {
        agentId,
        sessionKey,
        loopDetection: resolveToolLoopDetectionConfig({ cfg, agentId }),
      },
    });
    if (hookResult.blocked) {
      sendJson(res, 403, {
        ok: false,
        error: { type: "tool_call_blocked", message: hookResult.reason },
      });
      return true;
    }
    // oxlint-disable-next-line typescript/no-explicit-any
    const result = await (tool as any).execute?.(toolCallId, hookResult.params);
    sendJson(res, 200, { ok: true, result });
  } catch (err) {
    const inputStatus = resolveToolInputErrorStatus(err);
    if (inputStatus !== null) {
      sendJson(res, inputStatus, {
        ok: false,
        error: { type: "tool_error", message: getErrorMessage(err) || "invalid tool arguments" },
      });
      return true;
    }
    logWarn(`tools-invoke: tool execution failed: ${String(err)}`);
    sendJson(res, 500, {
      ok: false,
      error: { type: "tool_error", message: "tool execution failed" },
    });
  }

  return true;
}
