import { randomUUID } from "node:crypto";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import { isOrdinaryAgentAuthorizedForHarnessTarget } from "../../agents/agent-harness/ordinary-eligibility.js";
import { getAgentHarness } from "../../agents/agent-harness/store.js";
import {
  harnessSessionHasPolicy,
  harnessToolDoorLimits,
  harnessToolServed,
} from "../../agents/harness-permissions/index.js";
import { resolveSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import { resolveSessionOwnerAuthority } from "../../agents/session-owner-authority.js";
import { scrubHarnessArgsFor } from "../../agents/tool-result-mask/harness-secrets.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import { TEAMMATE_SEND_TOOL_NAME, TEAMMATE_TOOL_NAME } from "../../agents/tools/policy/teammate-tools.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { type AgentToolDoorOutcome, invokeAgentDoorTool } from "../../gateway/agent-tool-door-invoke.js";
import { type AgentToolDoorRefusal, openAgentToolDoor } from "../../gateway/agent-tool-door.js";
import { sessionTurnUseContext } from "../../gateway/harness-pool/key-turn-context.js";
import { isSessionHalted } from "../../gateway/session-lifecycle-state.js";
import { recordLoopHolderAround } from "../../infra/loop-holders.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { type TurnOrigin, turnIsInside } from "../../sessions/message-origin.js";
import { isA2aSessionKeyShape } from "../../sessions/session-key-utils.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { teamChatTurnChain } from "../../sessions/team-chat-turn-chain.js";
import type { TeamChatCausalChain } from "../../sessions/team-chat.js";
import { harnessSessionVaultTool } from "../harness-session/vault-tool.js";
import type { McpSessionActor } from "../session-actor.js";
import { type McpSessionToolDefinition, McpToolError, type McpToolErrorCode } from "../tool-definition.js";
import { answerOf, zodShapeOf } from "./agent-tool-shape.js";

/**
 * The agent's own tools, served on a coding harness's session MCP by its tool
 * policy (harness agents plan, decision 12 and contract 7), beside the session
 * tools that are the harness's own (`session-tools.ts`).
 *
 * THE SAME DOOR AS `/tools/invoke` (`gateway/agent-tool-door.ts`), opened for
 * the harness's session: its agent's policy pipeline, the operator-tool grant,
 * every boundary that door holds (Engram, Vault, the session's agent, the
 * jail), and the HTTP deny list. Then three more, because a harness is not the
 * operator and has no run of its own:
 *
 * - the per-agent allowlist reader is the ceiling, so an agent with no policy
 *   entry is served nothing (`allowlist.ts`);
 * - the fixed list a harness never gets (`agents/harness-permissions/tools.ts`), and
 *   the names its session tools already hold;
 * - the owner-only tools are dropped, as for a run whose sender is not the owner.
 *
 * THE TURN IT ACTS IN is the actor's (`McpSessionActor.turn`): the origin its
 * current ACP turn recorded and that turn's run, so `teammate` start finds a
 * turn from inside only when the operator's message started it, and the
 * operator's devices are judged by the same origin. Between turns it is an
 * unstamped turn: outside. A message it sends between turns is the one
 * exception: `teammate` speaks as its report on its work does
 * (`readHarnessReportTurn`, `reportTurnFor`). Its sandbox is
 * read from its agent, never assumed.
 *
 * THE LOOP LIMIT IS THE EXCHANGE'S. A send made in a turn a teammate's message
 * started carries that message's chain one hop on (`sessions/team-chat-turn-chain.ts`),
 * so a harness and an agent answering each other stop where two agents would.
 * A send in any other turn, one the harness started on its own included,
 * starts a chain. Nothing is sent for it at the end of a turn: it answers with
 * `teammate`, or not at all.
 *
 * THE VAULT is the harness's own (`oc_vault` in its harness form,
 * `harness-session/vault-tool.ts`): its policy decides whether it is served,
 * and the harness is the recipient, searching and using keys as files only.
 *
 * Each tool is the agent tool itself, its arguments its own schema converted
 * once (`zodShapeOf`) and its answer converted once (`answerOf`). A tool whose
 * schema does not convert is left out and logged once, never served half-checked.
 * The server is built per request (`server.runtime.ts`), so the list and the
 * call are the same door opened once, against the config and policy of that
 * request.
 */

const log = createSubsystemLogger("mcp");

const STANDING_REFUSAL =
  "This session no longer stands as Arc started it: the session has ended, its starter changed, or its harness was switched off. Nothing was done.";

const HALTED_REFUSAL =
  "This session is halted: its manager's message, or the operator's, resumes it. Nothing was done.";

export type SessionAgentToolDeps = {
  loadConfig: () => PlayerOneConfig;
  openDoor: typeof openAgentToolDoor;
  invoke: (call: Parameters<typeof invokeAgentDoorTool>[0]) => Promise<AgentToolDoorOutcome>;
  sandboxed: (cfg: PlayerOneConfig, sessionKey: string) => boolean;
  chainOf: (sessionKey: string) => TeamChatCausalChain | undefined;
  /** Whether a manager's halt stands on the session. */
  halted: (sessionKey: string) => boolean;
  /** The harness's own Vault tool, served in place of the agent's (`harness-session/vault-tool.ts`). */
  vaultTool: (cfg: PlayerOneConfig, sessionKey: string) => AnyAgentTool | null;
  /** The agent's `agent_harness` row (`agent-harness/store.ts`); the store's own when left out. */
  harnessOf?: (agentId: string) => { readOnly: boolean } | undefined;
  /** Session entry reader for ordinary-agent harness target and owner-authority checks. */
  readSessionEntry?: (sessionKey: string) => SessionEntry | undefined;
  /** The values its prose is masked of (`agents/tool-result-mask/harness-secrets.ts`); the real ones when left out. */
  secretValues?: (sessionKey: string) => Promise<readonly string[]>;
};

const DEFAULT_DEPS: SessionAgentToolDeps = {
  loadConfig,
  openDoor: openAgentToolDoor,
  invoke: invokeAgentDoorTool,
  sandboxed: (cfg, sessionKey) => resolveSandboxRuntimeStatus({ cfg, sessionKey }).sandboxed,
  chainOf: (sessionKey) => teamChatTurnChain(sessionKey),
  halted: isSessionHalted,
  vaultTool: harnessSessionVaultTool,
};

const VAULT_TOOL_NAME = "oc_vault";

/**
 * The arguments of the agent tools served here that carry prose to another session (a `teammate` message and its
 * title), masked of the stored secrets the harness may have read before they leave (security re-read of lane J, G3).
 */
const PROSE_ARGUMENTS = ["message", "title", "description", "note", "headline"] as const;

/** Tool names whose schema would not convert, each logged once per process. */
const skippedSchemas = new Set<string>();

function shapeOf(tool: AnyAgentTool): McpSessionToolDefinition["inputSchema"] | undefined {
  try {
    return zodShapeOf(tool.parameters);
  } catch (error) {
    if (!skippedSchemas.has(tool.name)) {
      skippedSchemas.add(tool.name);
      log.warn(
        `evt=mcp_agent_tool_skipped tool=${tool.name} reason=schema error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    }
    return undefined;
  }
}

const MESSAGING_TOOL_NAMES: ReadonlySet<string> = new Set([TEAMMATE_TOOL_NAME, TEAMMATE_SEND_TOOL_NAME]);

function explicitTurnOriginOf(origin: TurnOrigin): TurnOrigin | undefined {
  return origin.origin !== undefined ||
    origin.unreadable === true ||
    origin.doorDefault === true ||
    origin.sessionRefused === true ||
    origin.unverifiedReason !== undefined
    ? origin
    : undefined;
}

/** The messaging tools of a door opened for the harness's send turn, or none when that turn has no origin. */
function sendDoorFor(
  actor: McpSessionActor,
  openFor: (turn: { runId?: string; origin: TurnOrigin }) => ReturnType<typeof openAgentToolDoor>,
): AnyAgentTool[] | undefined {
  // Its messages to other sessions speak as its reports do (`McpSessionActor.reportTurn`): one rule for both.
  const send = actor.reportTurn ? actor.reportTurn() : actor.turn();
  if (send.origin.origin === undefined) {
    return undefined;
  }
  const opened = openFor(send);
  return opened.ok ? opened.tools.filter((tool) => MESSAGING_TOOL_NAMES.has(tool.name)) : undefined;
}

/** The door's tools, with its messaging tools replaced by the send door's when there is one. */
function withSendTools(tools: readonly AnyAgentTool[], sendTools: readonly AnyAgentTool[] | undefined): AnyAgentTool[] {
  if (!sendTools) {
    return [...tools];
  }
  return [...tools.filter((tool) => !MESSAGING_TOOL_NAMES.has(tool.name)), ...sendTools];
}

/** A door refusal as the tool error a harness reads: the door's own sentence. */
function refusalError(refusal: AgentToolDoorRefusal, toolName: string): McpToolError {
  if (refusal.status >= 500) {
    // The fault was logged where it happened (`invokeAgentDoorTool`); its internals stay there.
    return new McpToolError(
      "unavailable",
      `${toolName} failed; try again, or ask the operator to check the runtime log.`,
    );
  }
  const code: McpToolErrorCode =
    refusal.status === 400 ? "invalid_argument" : refusal.status === 404 ? "not_found" : "unavailable";
  return new McpToolError(code, refusal.error.message, refusal.error.type);
}

export type BuildSessionAgentToolsOptions = {
  /**
   * Restrict schema conversion and returned definitions to these exact tool
   * names (single-tool MCP `tools/call` dispatch). Every policy, sandbox,
   * Vault, standing, and halt check still runs identically; omitted means the
   * whole served universe (`tools/list`, `tools_search`, `tools_load`).
   */
  onlyToolNames?: ReadonlySet<string>;
  /**
   * Whether a between-turns request needs `sendDoorFor` (only true when the
   * request actually calls `teammate` or `teammate_send`). Defaults to true
   * when omitted so direct callers keep their prior contract.
   */
  includeSendDoor?: boolean;
};

/**
 * The tools the actor's agent may use here, as session tools, minus the names
 * in `reserved` (the session tools it already holds). Empty when the door
 * refuses the session, with one line saying why.
 */
export function buildSessionAgentTools(
  actor: McpSessionActor,
  reserved: ReadonlySet<string>,
  deps: SessionAgentToolDeps = DEFAULT_DEPS,
  options?: BuildSessionAgentToolsOptions,
): McpSessionToolDefinition[] {
  return recordLoopHolderAround(
    () => "mcp:build-session-tools",
    () => buildSessionAgentToolsInner(actor, reserved, deps, options),
  );
}

function buildSessionAgentToolsInner(
  actor: McpSessionActor,
  reserved: ReadonlySet<string>,
  deps: SessionAgentToolDeps,
  options?: BuildSessionAgentToolsOptions,
): McpSessionToolDefinition[] {
  const cfg = deps.loadConfig();
  const sessionKey = actor.sessionKey;
  const sandboxed = deps.sandboxed(cfg, sessionKey);
  // Only a harness agent's own row — or a runtime-recorded harness session for an
  // eligible ordinary trusted agent — gives a harness session a policy (review M6).
  const row = (deps.harnessOf ?? getAgentHarness)(actor.agentId);
  let ordinaryTrustedAgent = false;
  let sessionHasOwnerAuthority = false;
  if (!harnessSessionHasPolicy(row)) {
    if (!sandboxed && deps.harnessOf === undefined) {
      const entry = (deps.readSessionEntry ?? ((key: string) => readAcpSessionEntry({ sessionKey: key, cfg })?.entry))(
        sessionKey,
      );
      const target = readSessionTarget({ sessionKey, entry });
      if (
        target.status === "valid" &&
        target.target.kind === "harness" &&
        isOrdinaryAgentAuthorizedForHarnessTarget({
          agentId: actor.agentId,
          harness: target.target.harness,
          placeKind: target.target.place.kind,
          ...(target.target.place.kind === "sidekick" ? { nodeId: target.target.place.nodeId } : {}),
          cfg,
        })
      ) {
        ordinaryTrustedAgent = true;
        sessionHasOwnerAuthority = !isA2aSessionKeyShape(sessionKey) && entry?.ownerAuthority === true;
      }
    }
    if (!ordinaryTrustedAgent) {
      log.info(`evt=mcp_agent_tools_refused ${actor.logId} type=not_a_harness_agent session=${sessionKey}`);
      return [];
    }
  }
  const effectiveRow: { readOnly: boolean } = row ?? { readOnly: false };
  const wantedNames = options?.onlyToolNames
    ? [...options.onlyToolNames].filter((name) => !reserved.has(name) && harnessToolServed(name, effectiveRow))
    : undefined;
  if (wantedNames && wantedNames.length === 0) {
    return [];
  }
  const wantedSet = wantedNames ? new Set(wantedNames) : undefined;
  const singleToolName = wantedNames?.length === 1 ? wantedNames[0] : undefined;
  const turn = actor.turn();
  const chain = deps.chainOf(sessionKey);
  // The turn the harness session holds, from its own session (never the request): a key its tools ask for is judged by
  // it when no run is held here (T-1207). The operator's session is inside; a contact's or an unknown one is outside.
  const useContext = sessionTurnUseContext(sessionKey);
  // Between turns (`!turn.runId`), carry the session's starting/latest turn origin into `invokeAgentDoorTool` so
  // `outside-turn-gate` judges it with `isOutsideTurnForGate` (including `origin === "api"` on sandboxed agents)
  // while keeping operator-started harnesses working between turns (T-b491e53fd0ad).
  const gateTurnOrigin = !turn.runId
    ? actor.betweenTurnsOrigin
      ? actor.betweenTurnsOrigin()
      : explicitTurnOriginOf(turn.origin)
    : undefined;
  const openFor = (doorTurn: { runId?: string; origin: TurnOrigin }) => {
    const turnSenderIsOwner =
      ordinaryTrustedAgent &&
      !sandboxed &&
      turnIsInside(doorTurn.origin) &&
      doorTurn.origin.sessionRefused !== true &&
      resolveSessionOwnerAuthority({
        sessionKey,
        sessionOwnerAuthority: sessionHasOwnerAuthority,
        ownerAuthorityWithheld: doorTurn.origin.ownerAuthorityWithheld === true,
      }).isOwner;
    // What a harness is never served, and as whom, are the harness rules' (`harness-permissions/tools.ts`).
    const limits = harnessToolDoorLimits(reserved, {
      ordinaryTrustedAgent,
      senderIsOwner: turnSenderIsOwner,
    });
    return deps.openDoor({
      cfg,
      sessionKey,
      ...(singleToolName ? { toolName: singleToolName } : {}),
      deny: limits.deny,
      clampToAgentAllowlist: limits.clampToAgentAllowlist,
      turn: {
        ...(doorTurn.runId ? { runId: doorTurn.runId } : {}),
        // Stated, never left to the session's row: between turns the origin is outside, not the row's.
        operatorDeviceTurn: {
          sessionKey,
          ...(doorTurn.runId ? { runId: doorTurn.runId } : {}),
          origin: doorTurn.origin,
        },
        sandboxed,
        senderIsOwner: limits.senderIsOwner,
        ...(chain ? { teamChatChain: chain } : {}),
        useContext,
      },
    });
  };
  const wantsMessaging = wantedNames ? wantedNames.some((name) => MESSAGING_TOOL_NAMES.has(name)) : true;
  const needsSendDoor = !turn.runId && wantsMessaging && options?.includeSendDoor !== false;
  const onlyMessaging = Boolean(wantedNames && wantedNames.every((name) => MESSAGING_TOOL_NAMES.has(name)));
  let door: ReturnType<typeof openAgentToolDoor>;
  let sendDoor: AnyAgentTool[] | undefined;
  if (needsSendDoor && onlyMessaging) {
    // Between turns, a messaging-only call needs only the report-turn door (1 open instead of 2).
    const send = actor.reportTurn ? actor.reportTurn() : turn;
    door = openFor(send.origin.origin !== undefined ? send : turn);
    if (!door.ok) {
      log.info(`evt=mcp_agent_tools_refused ${actor.logId} type=${door.error.type} session=${sessionKey}`);
      return [];
    }
  } else {
    door = openFor(turn);
    if (!door.ok) {
      log.info(`evt=mcp_agent_tools_refused ${actor.logId} type=${door.error.type} session=${sessionKey}`);
      return [];
    }
    // A message sent between Arc's prompts speaks as the harness's report on its work does (`readHarnessReportTurn`);
    // its messaging tool alone comes through a door opened for that turn.
    sendDoor = needsSendDoor ? sendDoorFor(actor, openFor) : undefined;
  }
  // The policy decides whether the Vault is served; what is served is the harness's own form of it. A read-only
  // agent is served only reads (`harness-permissions/tools.ts`, review M4). Both `teammate_send` and `teammate`
  // stay in the served universe when policy permits both: `HARNESS_TOOL_KERNEL` lists `teammate_send` up front and
  // `teammate` loads on demand via `tools_load` when starting a chat (B2 option b).
  const tools = withSendTools(door.tools, sendDoor)
    .filter((tool) => (!wantedSet || wantedSet.has(tool.name)) && harnessToolServed(tool.name, effectiveRow))
    .flatMap((tool) =>
      tool.name === VAULT_TOOL_NAME
        ? [deps.vaultTool(cfg, sessionKey)].filter((own): own is AnyAgentTool => Boolean(own))
        : [tool],
    );
  return tools.flatMap((tool): McpSessionToolDefinition[] => {
    const inputSchema = shapeOf(tool);
    if (!inputSchema) {
      return [];
    }
    return [
      {
        name: tool.name,
        description: tool.description,
        inputSchema,
        ...(tool.prepareArguments ? { prepareArguments: tool.prepareArguments } : {}),
        async run(ctx, args) {
          ctx.actor.requireStanding(STANDING_REFUSAL);
          // A halted session does nothing more on its work, a turn it started on its own included.
          if (deps.halted(sessionKey)) {
            throw new McpToolError("unavailable", HALTED_REFUSAL);
          }
          const outcome = await deps.invoke({
            cfg,
            tool,
            agentId: door.agentId,
            sessionKey,
            // Its prose reaches another session and that session's model: masked as its reply is.
            args: await scrubHarnessArgsFor(sessionKey, args, PROSE_ARGUMENTS, deps.secretValues),
            toolCallId: `mcp-${randomUUID()}`,
            ...(turn.runId ? { runId: turn.runId } : {}),
            ...(gateTurnOrigin ? { turnOrigin: gateTurnOrigin } : {}),
            sandboxed,
            useContext,
            refusalsBySentence: true,
          });
          if (!outcome.ok) {
            throw refusalError(outcome, tool.name);
          }
          return await answerOf(async () => outcome.result, tool.name);
        },
      },
    ];
  });
}
