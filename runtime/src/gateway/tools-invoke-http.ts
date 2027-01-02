import type { IncomingMessage, ServerResponse } from "node:http";
import { TOOLS_CODING } from "../agents/tools/policy/agent-tool-groups.js";
import { resolveOcToolAlias } from "../agents/tools/registry/tool-name-alias.js";
import {
  ACCOUNT_ID_HEADER,
  MESSAGE_CHANNEL_HEADER,
  MESSAGE_TO_HEADER,
  THREAD_ID_HEADER,
  readWireHeader,
} from "../canon/wire-headers.js";
import { loadConfig } from "../config/config.js";
import { resolveMainSessionKey } from "../config/sessions.js";
import { classifySessionKeyShape } from "../routing/session-key.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import { shortenOwnerFailureIn } from "../sessions/owner-failure-text.js";
import { isWellFormedSessionKey } from "../sessions/session-key-utils.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import { invokeAgentDoorTool } from "./agent-tool-door-invoke.js";
import { openAgentToolDoor } from "./agent-tool-door.js";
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
import { WRITE_SCOPE } from "./method-scopes.js";
import { isPlatformCallerOwnedSessionKey } from "./platform-caller-session.js";
import {
  PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE,
  sendPlatformCallerManageHttpError,
} from "./platform-caller.js";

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
    platformCallerScope: WRITE_SCOPE,
    platformCallerRoute: "POST /tools/invoke",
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
  const isSoftwareCaller = authResult.method === "platform-caller";
  if (isSoftwareCaller) {
    // Software callers (D-1126): require an explicit existing software-owned session key before
    // `describeUnacceptedSessionKey`, `resolveMainSessionKey`, and `openAgentToolDoor`, so omitted,
    // `"main"`, operator, jailed/public-agent, missing, and other-actor keys all return the exact
    // same `403 manage-is-a-persons` (never defaulting to main and never acting as an existence oracle).
    if (!rawSessionKey || !isPlatformCallerOwnedSessionKey(authResult.user, rawSessionKey)) {
      sendPlatformCallerManageHttpError(res, PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE);
      return true;
    }
  }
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
  // inheritance. Names come from `canon/wire-headers`. Software callers never
  // supply outbound channel/target headers.
  const apiTurnOrigin: TurnOrigin | undefined =
    authResult.method === "platform-caller" ? { origin: "api", passedOn: false } : undefined;
  const readHeader = wireHeaderReader(req);
  const door = openAgentToolDoor({
    cfg,
    sessionKey,
    toolName,
    messageChannel: isSoftwareCaller
      ? undefined
      : normalizeMessageChannel(readWireHeader(readHeader, MESSAGE_CHANNEL_HEADER) ?? ""),
    accountId: isSoftwareCaller ? undefined : readWireHeader(readHeader, ACCOUNT_ID_HEADER),
    agentTo: isSoftwareCaller ? undefined : readWireHeader(readHeader, MESSAGE_TO_HEADER),
    agentThreadId: isSoftwareCaller ? undefined : readWireHeader(readHeader, THREAD_ID_HEADER),
    // HTTP callers consume tool output directly; preserve raw media invoke payloads.
    allowMediaInvokeCommands: true,
    ...(apiTurnOrigin
      ? {
          turn: {
            senderIsOwner: false,
            operatorDeviceTurn: { origin: apiTurnOrigin },
          },
        }
      : {}),
  });
  if (!door.ok) {
    sendJson(res, door.status, { ok: false, error: door.error });
    return true;
  }

  const resolvedToolName = resolveOcToolAlias(toolName, (candidate) => door.tools.some((t) => t.name === candidate));
  const tool = resolvedToolName ? door.tools.find((t) => t.name === resolvedToolName) : undefined;
  if (!tool) {
    sendJson(res, 404, {
      ok: false,
      error: { type: "not_found", message: unavailableToolMessage(toolName) },
    });
    return true;
  }

  const ownerAuthorized = authResult.method === "token" || authResult.method === "password";
  const outcome = await invokeAgentDoorTool({
    cfg,
    tool,
    agentId: door.agentId,
    sessionKey,
    args,
    action,
    toolCallId: `http-${Date.now()}`,
    // Gateway token or password auth belongs to the operator's own setup (Design Gate item 6).
    ...(ownerAuthorized ? { ownerAuthorized: true } : {}),
    ...(apiTurnOrigin ? { turnOrigin: apiTurnOrigin } : {}),
    ...(isSoftwareCaller ? { strictSchemaValidation: true } : {}),
  });
  if (!outcome.ok) {
    sendJson(res, outcome.status, {
      ok: false,
      error: ownerAuthorized ? outcome.error : shortenOwnerFailureIn(outcome.error),
    });
    return true;
  }
  sendJson(res, 200, {
    ok: true,
    result: ownerAuthorized ? outcome.result : shortenOwnerFailureIn(outcome.result),
  });
  return true;
}
