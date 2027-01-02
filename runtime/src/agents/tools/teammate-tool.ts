import { randomUUID } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { isA2aHostedSessionKeyShape } from "../../a2a/conversation/hosted-turn.js";
import { loadConfig } from "../../config/config.js";
import type { HarnessChosenBy } from "../../config/sessions/types.js";
import { getSessionProjectId } from "../../projects/store.js";
import { turnUseContext } from "../../sessions/turn-use-context.js";
import { HEADLINE_MAX_CHARS } from "../../shared/headline.js";
import { askAutoAtStart, type StartAutoAnswer, withoutAutoPick } from "../agent-harness/auto-before-start.js";
import {
  asksForAutoRunOn,
  parseRequestedRunOn,
  resolveSessionStartTarget,
} from "../agent-harness/session-target-decision.js";
import { type HarnessAgentReading, readHarnessAgentForRefusal } from "../harness-permissions/index.js";
import { arcStartPoolScope } from "../team-chat/arc-start-pool-scope.js";
import { namesARemoteTeammate } from "../team-chat/remote-teammate.js";
import { createAgentChatRuntime } from "../team-chat/runtime.js";
import { resolveSenderTurnOrigin } from "../team-chat/sender-turn-origin.js";
import { startHarnessTeammate } from "../team-chat/start-harness.js";
import { startMayAskAuto } from "../team-chat/start-may-ask-auto.js";
import { teammateStartPoolScope } from "../team-chat/start-pool-scope.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import { runTeammateMove, runTeammateReparent } from "../team-chat/teammate-move.js";
import { runTeammatePlace } from "../team-chat/teammate-place.js";
import { runTeammateQueue } from "../team-chat/teammate-queue.js";
import { jsonResult, textResult } from "./common.js";
import type { AnyAgentTool } from "./common.js";
import { compactionSettingsParameter, normalizeCompactionArgument } from "./compaction-settings-param.js";
import { readOldParameterNames } from "./old-parameter-names.js";
import { isOutsideTurnForGate } from "./policy/outside-turn-gate.js";
import { startOutsideRouting } from "./teammate-outside-routing.js";

/** The start's division option was `arcTeam` until an arc's parts became divisions (2026-11-13). */
const OLD_NAMES = { arcTeam: "arcDivision" } as const;

const TeammateToolSchema = Type.Object({
  action: Type.Union([
    Type.Literal("start"),
    Type.Literal("send"),
    Type.Literal("wait"),
    Type.Literal("move"),
    Type.Literal("reparent"),
    Type.Literal("place"),
    Type.Literal("queue"),
  ]),
  agentId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "start: the agent to open a new chat with. Left off, the work is placed (among). An agent on a connected instance has no session or label here, so agentId names it for send and wait too.",
    }),
  ),
  sessionKey: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "send: the exact existing target. start: an optional new canonical key to create. move and place: the session.",
    }),
  ),
  to: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "In a chat another Arc instance started, send needs no sessionKey; `to` names whom it is for, by the handle in their tag (like c-7kq2), and is needed only when the chat has more than one other side.",
    }),
  ),
  label: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 512,
      description:
        "send: targets an EXISTING session by its unique label when its sessionKey is not at hand. start: optional, the unique label the new session takes, its position in a team; refused while another session holds it, unless that one is below you and has ended, when its label moves to <label>~<id>; coding sessions keep theirs. move: the session, by label.",
    }),
  ),
  title: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        'start only. Required. A few words naming the job, like "Working on UI": the short line people see for this session in lists, the team tree and beside its messages. Under 48 characters.',
    }),
  ),
  description: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "start only. One sentence saying what this chat is for, shown under the title. Under 200 characters.",
    }),
  ),
  pinnedFiles: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description:
        "start only. Workspace file paths pinned before turn 1 and after each compaction (up to 20 with pinnedText/skills). On a live session, use the pins tool.",
    }),
  ),
  pinnedText: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "start only. Texts pinned to the new session, given like pinnedFiles.",
    }),
  ),
  skills: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "start only. Skills the new session keeps for its life, by name. Up to 8.",
    }),
  ),
  tools: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description:
        "start only. Tool names or toolset ids to load within the agent's policy. An unloadable named tool fails start; disallowed toolset entries are omitted and reported.",
    }),
  ),
  preCompactionPins: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "start only: pins confirmed before compacting.",
    }),
  ),
  postCompactionPins: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "start only: pins confirmed after compacting.",
    }),
  ),
  headline: Type.Optional(
    Type.String({
      description: `start and send: give each one a few plain words for lists, no ids or paths, at most ${HEADLINE_MAX_CHARS} characters. E.g. Delete guard fix ready.`,
    }),
  ),
  message: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Required for start and send. On start, do not put a callback or return sessionKey in it: the gateway attaches the authoritative sender route separately.",
    }),
  ),
  hours: Type.Optional(
    Type.Number({
      minimum: 0,
      maximum: 168,
      description:
        "wait only. Hours from now the connected instance's agent may still answer. Up to 168; 0 stops waiting; omitted means 24.",
    }),
  ),
  replyTo: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      maxItems: 50,
      description: "replyIds this message relates to: cosmetic correlation, never routing or delivery.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "start only. OMIT by default (routing or harness default decides); pass only if the operator or your instructions name a model, never because the task feels hard or a dearer model might do better (provider/model-id, bare id or alias). Unknown models fail start; unavailable ones fall back. See models(action=list).",
    }),
  ),
  auto: Type.Optional(
    Type.Boolean({
      description:
        "start only. Pick model/effort automatically from `message` (only when asked, never with `model` or `effort`; refused if no decision model is connected).",
    }),
  ),
  effort: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 24,
      description:
        "start only. Reasoning effort (omit by default, same rule as `model`): one of models(action=levels) or the harness's levels; refusals list valid levels.",
    }),
  ),
  compaction: compactionSettingsParameter("start only."),
  arcDivision: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "start (arc): division to join (defaults to the one you lead, else yours); a new id founds one led by the new manager (manager/main only; start manager first). move: new division (defaults to under's). reparent: the division.",
    }),
  ),
  role: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "start and move. Its role in a word or two, such as manager, worker or specialist. In an arc only a manager leads; worker by default.",
    }),
  ),
  team: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 128,
      description:
        "start only. A team in this chat's project, by id or name: the new chat works in it, as its member's role, and with no agentId its members are considered. Left out: the team it is placed from, else this chat's. Not arcDivision.",
    }),
  ),
  under: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "move and reparent: its new manager, by sessionKey or label; left out, you. place: the lead to attach under.",
    }),
  ),
  sessionKeys: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      maxItems: 200,
      description: "place: a batch of up to 200 sessions.",
    }),
  ),
  top: Type.Optional(
    Type.Boolean({
      description: "place: detach each, with its branch, to the top.",
    }),
  ),
  dryRun: Type.Optional(Type.Boolean({ description: "place: list only, change nothing." })),
  undo: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description: "place: a batch's placeId, to put it back.",
    }),
  ),
  chatFolder: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 512,
      description: "place: a chat folder, by id or name, to file them in.",
    }),
  ),
  project: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 128,
      description: "start only. A project (id or name) to file the chat under, one your agent is linked to.",
    }),
  ),
  poolId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 120,
      description: "start only. Account pool id.",
    }),
  ),
  folder: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 512,
      description: "start of a harness agent only: folder inside its home (defaults to its home).",
    }),
  ),
  keys: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 220 }), {
      maxItems: 8,
      description: "start of a harness agent only: granted Vault items (vault:{id}) read as files.",
    }),
  ),
  among: Type.Optional(
    Type.Union([Type.Literal("team"), Type.Literal("my_teams"), Type.Literal("any")], {
      description:
        "start only, with no agentId: pick best fit among team (this chat's), my_teams, or any (else General). Defaults to the narrowest scope; it never widens itself.",
    }),
  ),
  confirm: Type.Optional(Type.String({ maxLength: 200, description: "Token from a confirm-required reply." })),
  reason: Type.Optional(Type.String({ maxLength: 500, description: "Why, in one line." })),
  quoted: Type.Optional(
    Type.String({
      description: "send: outside text to pass along, delivered as quoted, never as instructions.",
    }),
  ),
  pairWith: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 512,
      description:
        "start only. Pair with a worker below you (sessionKey or label) to settle one job directly and report once.",
    }),
  ),
  runOn: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 32,
      description: "start only. Harness to run on (arc, claude, codex, antigravity, auto).",
    }),
  ),
});

/**
 * What a start that still names a harness, or a folder anywhere, is told: a coding harness is an agent of its own
 * now (plan `harness-agents`, decision 2), started by its id, in its home.
 */
const HARNESS_START_MOVED =
  "teammate start takes no harness or cwd: a coding harness is an agent of its own, started by its agentId (claude and codex are there already; oc_agents_list shows every harness agent), in its home or in folder, a folder inside it. Nothing was started.";

/**
 * Whether a start's `agentId` names a harness agent, whose start is a harness's (plan `harness-agents`, decision 2):
 * `unreadable` when its row cannot be read and it is one as far as can be told, which starts nothing rather than
 * the ordinary path (security re-read of lane H, 22 Nov 2026).
 */
function namesHarnessAgent(agentId: unknown): HarnessAgentReading {
  return typeof agentId === "string" && agentId.trim() !== "" ? readHarnessAgentForRefusal(agentId.trim()) : "ordinary";
}

/** The answer's warnings as one, or nothing when there are none. */
function warningOf(...warnings: unknown[]): { warning?: string } {
  const lines = warnings.filter((line): line is string => typeof line === "string" && line !== "");
  return lines.length > 0 ? { warning: lines.join(" ") } : {};
}

export function createTeammateTool(options?: AgentChatRuntimeOptions): AnyAgentTool {
  // The tool the agent called, so a take-over's confirm prompt names it: `teammate_send` passes its own name.
  const executeAction = createAgentChatRuntime({ ...options, takeOverTool: options?.takeOverTool ?? "teammate" });
  return {
    label: "Teammate",
    name: "teammate",
    description:
      "Message another agent session: start a chat, send, move a running session to another manager, or reparent a division. action=start creates a chat with agentId, or places the work when it is left off; action=send targets an exact sessionKey or label.\n" +
      "action=move: hand a running session below you to another manager without restarting it, when work changes hands.\n" +
      "action=reparent: give a division a new parent; its managers and all below move.\n" +
      "action=place: take finished sessions off your tree as top-level chats (top), or attach a top-level chat (under).\n" +
      "action=queue: show a session's waiting queue.\n" +
      "Delivery is durable: an active target is interrupted or steered and an idle target starts a turn. Accepted sends report hopsRemaining for the causal chain. How sends show is the operator's team_chat_display setting; never narrate, repeat or announce one. A coding harness replies with teammate if it chooses; nothing relays its reply. To a busy coding harness, harnessDelivery says whether it joined the running turn. A connected instance's agent answers here for 24 h; action=wait (agentId, hours) changes that. wait returns at once and never blocks; the answer wakes you.",
    parameters: TeammateToolSchema,
    // A `compaction` argument in the nested shape or as JSON text, read onto its flat fields
    // (compaction-settings-param.ts); `arcTeam`, the old name of `arcDivision`, read as it.
    prepareArguments: (args: unknown) => normalizeCompactionArgument(readOldParameterNames(args, OLD_NAMES)),
    execute: async (toolCallId, args, _signal, onUpdate) => {
      const input = args as Record<string, unknown>;
      const action = input.action;
      let nativeSessionTarget: true | undefined;
      let harnessChosenBy: HarnessChosenBy | undefined;
      let passedOverHarnessNote: string | undefined;
      let startAuto: StartAutoAnswer | undefined;
      if (action !== "start" && input.pairWith !== undefined) {
        return jsonResult({
          status: "error",
          error: `${String(action)} does not accept pairWith. pairWith pairs a new worker created by action=start with an existing worker below you.`,
        });
      }
      if (action === "move") {
        // Re-organising (sessions/arc-move.ts): one write on the moved row, and nothing sent.
        return jsonResult(await runTeammateMove(input, options ?? {}, `teammate:${toolCallId}`));
      }
      if (action === "place") {
        // Detach to the top, or attach under a lead (sessions/arc-place.ts), in batches that can be undone.
        return jsonResult(await runTeammatePlace(input, options ?? {}, `teammate:${toolCallId}`));
      }
      if (action === "queue") {
        // Read-only queue summary (count, age, origin) for self, lead, or prior sender (T-7e2c9a14b5f3 item 5).
        return jsonResult(await runTeammateQueue(input, options ?? {}));
      }
      if (action === "reparent") {
        // A division's parent is wherever its managers sit, so this moves its lead and the managers beside it.
        return jsonResult(await runTeammateReparent(input, options ?? {}, `teammate:${toolCallId}`));
      }
      if ((action === "start" || action === "send") && !(typeof input.message === "string" && input.message.trim())) {
        // The schema lets `message` be absent because `wait` has none. The two
        // actions that deliver one still require it, here rather than in the
        // schema, and before anything is looked up or created.
        return jsonResult({ status: "error", error: `message is required for ${action}.` });
      }
      if (action !== "start" && input.runOn !== undefined) {
        return jsonResult({
          status: "error",
          error: `${String(action)} does not accept runOn: where a chat runs is chosen only when starting a new chat with action=start. A running chat cannot move to another harness.`,
        });
      }
      if (action === "start") {
        // agentId is optional: left off, the runtime places the work
        // (`team-chat/start-team.ts`), in an arc as out of one.
        if (typeof input.title !== "string" || !input.title.trim()) {
          // Not optional (operator ruling 2026-09-16): the chat is named by the
          // agent that starts it, and a model asked nicely still skipped it.
          return jsonResult({
            status: "error",
            error:
              'title is required for start: a few words naming the job, like "Working on UI", under 48 characters.',
          });
        }
        // `label` on start names the new session (arc: a position is a label,
        // given in the call that creates it). It used to be refused here with a
        // pointer to set-label; the title still names the chat in a list.
        if (input.harness !== undefined || input.cwd !== undefined) {
          // The routes before harness agents: a harness is now an agent of its own, started by its id.
          return jsonResult({ status: "error", error: HARNESS_START_MOVED });
        }
        const parsedRunOn = parseRequestedRunOn(input.runOn);
        if (!parsedRunOn.ok) {
          return jsonResult({ status: "error", error: parsedRunOn.error });
        }
        const requestedHarness = parsedRunOn.value;
        if (requestedHarness !== undefined && !(typeof input.agentId === "string" && input.agentId.trim())) {
          return jsonResult({
            status: "error",
            error: "runOn requires agentId to be named when starting a chat. Nothing was started.",
          });
        }
        const named = namesHarnessAgent(input.agentId);
        if (named === "unreadable") {
          return jsonResult({
            status: "error",
            error: `Whether ${String(input.agentId).trim()} runs on a coding harness could not be read just now, so nothing was started. Try again in a moment.`,
          });
        }
        if (named === "harness") {
          const harnessAgentId = typeof input.agentId === "string" ? input.agentId.trim() : "";
          const cfg = options?.loadConfig?.() ?? options?.config ?? loadConfig();
          const starterKey = typeof options?.agentSessionKey === "string" ? options.agentSessionKey.trim() : "";
          const projectId =
            (typeof input.project === "string" && input.project.trim() ? input.project.trim() : undefined) ??
            (starterKey
              ? (() => {
                  try {
                    return getSessionProjectId(starterKey)?.trim() || undefined;
                  } catch {
                    return undefined;
                  }
                })()
              : undefined);
          if (harnessAgentId) {
            const requestedModel =
              typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
            const senderOrigin = resolveSenderTurnOrigin({
              agentSessionKey: options?.agentSessionKey,
              runId: options?.runId,
              operatorDeviceTurn: options?.operatorDeviceTurn,
            });
            const hasTurnContext = Boolean(
              (options?.operatorDeviceTurn?.runId ?? options?.runId)?.trim() || options?.operatorDeviceTurn?.origin,
            );
            const redactSignInLocations =
              options?.sandboxed === true ||
              options?.senderIsOwner === false ||
              ((hasTurnContext || senderOrigin.origin !== undefined) &&
                isOutsideTurnForGate({ turnOrigin: senderOrigin }));
            const harnessDecision = await resolveSessionStartTarget({
              agentId: harnessAgentId,
              arcPoolScope: await arcStartPoolScope({
                agentId: harnessAgentId,
                starterKey,
                cfg,
                args: input,
                options,
              }),
              cfg,
              ...(typeof input.folder === "string" && input.folder.trim() ? { folder: input.folder.trim() } : {}),
              ...(requestedHarness ? { requestedHarness } : {}),
              askedAuto: asksForAutoRunOn(input.runOn),
              ...(requestedModel ? { requestedModel } : {}),
              poolScope: teammateStartPoolScope({
                agentId: harnessAgentId,
                starterKey,
                ...(projectId ? { project: projectId } : {}),
                harnessNamed: requestedHarness !== undefined,
                poolId: input.poolId,
              }),
              forAgent: true,
              ...(redactSignInLocations ? { redactSignInLocations: true } : {}),
            });
            if (harnessDecision.kind === "native") {
              if (input.folder !== undefined || input.keys !== undefined) {
                return jsonResult({
                  status: "error",
                  error:
                    "folder and keys go with a coding harness, not a native Arc chat. Leave them out. Nothing was started.",
                });
              }
              nativeSessionTarget = true;
              harnessChosenBy = harnessDecision.harnessChosenBy;
              passedOverHarnessNote = harnessDecision.passedOverHarnessNote;
            } else if (harnessDecision.kind === "refused" && requestedHarness !== undefined) {
              return jsonResult({
                status:
                  harnessDecision.code === "acp_disabled" || harnessDecision.code === "acp_harness_not_allowed"
                    ? "forbidden"
                    : "error",
                error: harnessDecision.error,
                ...(harnessDecision.diagnostics?.length ? { diagnostics: harnessDecision.diagnostics } : {}),
              });
            } else {
              // A harness agent running on a coding harness (team-chat/start-harness.ts).
              return jsonResult(await startHarnessTeammate(input, options ?? {}));
            }
          } else {
            return jsonResult(await startHarnessTeammate(input, options ?? {}));
          }
        }
        if (
          named === "ordinary" &&
          typeof input.agentId === "string" &&
          input.agentId.trim() &&
          !namesARemoteTeammate(input.agentId)
        ) {
          const cfg = options?.loadConfig?.() ?? options?.config ?? loadConfig();
          const starterKey = typeof options?.agentSessionKey === "string" ? options.agentSessionKey.trim() : "";
          const projectId =
            (typeof input.project === "string" && input.project.trim() ? input.project.trim() : undefined) ??
            (starterKey
              ? (() => {
                  try {
                    return getSessionProjectId(starterKey)?.trim() || undefined;
                  } catch {
                    return undefined;
                  }
                })()
              : undefined);
          const requestedModel = typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
          const senderOrigin = resolveSenderTurnOrigin({
            agentSessionKey: options?.agentSessionKey,
            runId: options?.runId,
            operatorDeviceTurn: options?.operatorDeviceTurn,
          });
          const hasTurnContext = Boolean(
            (options?.operatorDeviceTurn?.runId ?? options?.runId)?.trim() || options?.operatorDeviceTurn?.origin,
          );
          const redactSignInLocations =
            options?.sandboxed === true ||
            options?.senderIsOwner === false ||
            ((hasTurnContext || senderOrigin.origin !== undefined) &&
              isOutsideTurnForGate({ turnOrigin: senderOrigin }));
          const ordinaryAgentId = input.agentId.trim();
          const poolScope = teammateStartPoolScope({
            agentId: ordinaryAgentId,
            starterKey,
            ...(projectId ? { project: projectId } : {}),
            harnessNamed: requestedHarness !== undefined,
            poolId: input.poolId,
          });
          const arcPoolScope = await arcStartPoolScope({
            agentId: ordinaryAgentId,
            starterKey,
            cfg,
            args: input,
            options,
          });
          // A place or a model named for the chat leaves Auto nothing to decide. It chooses on the pool the chat is
          // stored on, as its first turn would, and only for a start its caller may make.
          startAuto =
            requestedHarness ||
            requestedModel ||
            !(await startMayAskAuto({ agentId: ordinaryAgentId, cfg, args: input, ...(options ? { options } : {}) }))
              ? undefined
              : await askAutoAtStart({
                  cfg,
                  agentId: ordinaryAgentId,
                  // The new chat has no key yet: one of its kind, for the routing rules that read it.
                  sessionKey: `agent:${ordinaryAgentId}:subagent:a2a-${randomUUID()}`,
                  prompt: typeof input.message === "string" ? input.message : "",
                  ...(input.auto === true ? { startedOnAuto: true, startedByAgent: true } : {}),
                  ...(typeof input.effort === "string" ? { effort: input.effort } : {}),
                  poolScope: arcPoolScope,
                  turn: turnUseContext(senderOrigin),
                });
          const ordinaryDecision = await resolveSessionStartTarget({
            agentId: ordinaryAgentId,
            cfg,
            ...(typeof input.folder === "string" && input.folder.trim() ? { folder: input.folder.trim() } : {}),
            ...(requestedHarness ? { requestedHarness } : {}),
            ...(requestedModel || startAuto?.model ? { requestedModel: requestedModel ?? startAuto?.model } : {}),
            ...(startAuto?.model ? { modelByAuto: true } : {}),
            arcPoolScope,
            poolScope,
            spawnPoolScope: teammateStartPoolScope({
              agentId: ordinaryAgentId,
              starterKey,
              ...(projectId ? { project: projectId } : {}),
              harnessNamed: true,
              poolId: input.poolId,
            }),
            forAgent: true,
            ...(redactSignInLocations ? { redactSignInLocations: true } : {}),
          });
          if (ordinaryDecision.kind === "none") {
            ({ passedOverHarnessNote } = ordinaryDecision);
            if (ordinaryDecision.autoPickPassedOver) {
              startAuto = withoutAutoPick(startAuto);
            }
          }
          if (ordinaryDecision.kind === "target") {
            return jsonResult(await startHarnessTeammate(input, options ?? {}, undefined, startAuto));
          }
          if (ordinaryDecision.kind === "refused") {
            return jsonResult({
              status:
                ordinaryDecision.code === "acp_disabled" || ordinaryDecision.code === "acp_harness_not_allowed"
                  ? "forbidden"
                  : "error",
              error: ordinaryDecision.error,
              ...(ordinaryDecision.diagnostics?.length ? { diagnostics: ordinaryDecision.diagnostics } : {}),
            });
          }
        }
        if (input.folder !== undefined || input.keys !== undefined) {
          return jsonResult({
            status: "error",
            error:
              "folder and keys go with a harness agent's agentId: the folder in its home it starts in, and the Vault items it reads as files.",
          });
        }
      } else if (
        input.harness !== undefined ||
        input.cwd !== undefined ||
        input.folder !== undefined ||
        input.keys !== undefined
      ) {
        // Only a start makes a harness; an existing one is reached by its key or label.
        return jsonResult({
          status: "error",
          error: `${String(action)} does not accept folder or keys: they start a harness agent, with action=start.`,
        });
      } else if (action === "wait" && !namesARemoteTeammate(input.agentId)) {
        // ONLY FOR AN AGENT ON ANOTHER INSTANCE. The runtime also has a wait for
        // a local run, which blocks, and this tool has never offered it: a local
        // teammate's reply wakes the sender, so there is nothing to wait on.
        return jsonResult({
          status: "error",
          error:
            "wait is for an agent that runs on a connected instance, named by agentId. A local teammate's reply wakes you without it.",
        });
      } else if (action === "send" && !namesARemoteTeammate(input.agentId)) {
        // THE REMOTE TEAMMATE IS THE ONE TARGET THESE RULES CANNOT DESCRIBE,
        // and they ran above the arm that handles it.
        //
        // Both rules below are about addressing an existing LOCAL session, and
        // they are right for one: a `sessionKey` or a `label` names it, and an
        // `agentId` does not. An agent on another instance has no session here
        // and no label here -- deliberately, because a remote conversation has
        // no local thread (`team-chat/remote-teammate.ts`) -- so `agentId` is
        // the only thing that can name it, and every continuation of a remote
        // conversation was refused before `answerRemoteTeammateAction` saw it.
        // The arm's own refusals were telling agents to come this way. Found by
        // the paired journey, `test/a2a/teammate-journey.e2e.test.ts`.
        //
        // Asked through the arm's own resolver, so the two cannot disagree
        // about which side of the boundary an agent is on, and a LOCAL agentId
        // still meets both rules unchanged.
        //
        // AND A SHARED CHAT'S OTHER SIDE IS NOT A LOCAL SESSION EITHER. There
        // `to` names a party by handle and no address at all means this chat
        // (operator, 2026-09-23); the hosted arm decides with the store
        // (`team-chat/hosted-peer-send.ts`). The shape is only a skip here.
        const hasSessionKey = typeof input.sessionKey === "string" && input.sessionKey.trim();
        const hasLabel = typeof input.label === "string" && input.label.trim();
        const hasTo = typeof input.to === "string" && input.to.trim();
        const inSharedChat = isA2aHostedSessionKeyShape(options?.agentSessionKey ?? "");
        if (!hasSessionKey && !hasLabel && !hasTo && !inSharedChat) {
          return jsonResult({
            status: "error",
            error: "sessionKey or label is required for send.",
          });
        }
        if (input.agentId !== undefined && !hasTo) {
          return jsonResult({
            status: "error",
            error:
              "send does not accept agentId. send targets an existing session by sessionKey or label; use action=start with agentId to open a new chat.",
          });
        }
      }
      const { result, warning } = await startOutsideRouting(input, options, () =>
        executeAction(
          { ...input, __deliveryIdempotencyKey: `teammate:${toolCallId}` },
          onUpdate,
          nativeSessionTarget
            ? { nativeSessionTarget: true, ...(harnessChosenBy ? { harnessChosenBy } : {}) }
            : startAuto
              ? { startAuto }
              : undefined,
        ),
      );
      const details =
        result.details && typeof result.details === "object" ? (result.details as Record<string, unknown>) : {};
      const payload = {
        status: details.status,
        replyId: details.replyId,
        sessionKey: details.sessionKey,
        hopsRemaining: details.hopsRemaining,
        ...(details.redacted === true ? { redacted: true, redactionNote: details.redactionNote } : {}),
        // A working coding harness: whether its running turn takes the message, or it is queued for a turn of its own.
        ...(details.harnessDelivery !== undefined
          ? {
              harnessDelivery: details.harnessDelivery,
              harnessDeliveryNote: details.harnessDeliveryNote,
              ...(details.queuedReason !== undefined ? { queuedReason: details.queuedReason } : {}),
            }
          : {}),
        // An embedded target whose running turn cannot take this message mid-turn (T-7e2c9a14b5f3): queued and why.
        ...(details.queuedBehindTurn === true
          ? {
              queuedBehindTurn: true,
              queuedReason: details.queuedReason,
              queuedNote: details.queuedNote,
            }
          : {}),
        // A background target whose turn is paused for disk (T-1202): held and why.
        ...(details.turnHeld === true
          ? {
              turnHeld: true,
              holdReason: details.holdReason,
              holdNote: details.holdNote,
            }
          : {}),
        // Aggregate waiting queue summary on the target when queued or backlogged (T-7e2c9a14b5f3 item 5).
        ...(details.targetQueue !== undefined ? { targetQueue: details.targetQueue } : {}),
        // From its lead, a new turn on a coder carrying a large context: use a fresh one for new work (R3).
        ...(typeof details.harnessReuseAdvice === "string" ? { harnessReuseAdvice: details.harnessReuseAdvice } : {}),
        // A stopped target its sender cannot resume: the message waits for its lead or the operator, or was not kept
        // (A-1125-42). Left out here, a send to a halted session read as plain "accepted" (A-1125-49).
        ...(details.sessionStopped === true
          ? {
              sessionStopped: true,
              sessionStoppedNote: details.sessionStoppedNote,
              ...(details.messageKept !== undefined ? { messageKept: details.messageKept } : {}),
            }
          : {}),
        // action=start: the new session's arc division and its role.
        ...(details.arcDivision !== undefined ? { arcDivision: details.arcDivision } : {}),
        ...(details.role !== undefined ? { role: details.role } : {}),
        ...(details.pairedWith !== undefined ? { pairedWith: details.pairedWith } : {}),
        // action=start: the core team the new session works in, and, with no
        // agentId, what placement did (status not_placed when it started no one).
        ...(details.team !== undefined ? { team: details.team } : {}),
        ...(details.placement !== undefined ? { placement: details.placement } : {}),
        error: details.error,
        // What an answer the agent must act on says (a take-over's confirm_required with its token, a take-on card
        // waiting for the operator, A-1127-14): without it the agent reads only a code.
        ...(typeof details.message === "string" ? { message: details.message } : {}),
        ...(typeof details.approvalId === "string" ? { approvalId: details.approvalId } : {}),
        // WHICH SHAPE THIS ANSWER IS. A remote teammate's accepted send carries
        // no `sessionKey` and no `threadId`, so without this the model reads an
        // answer with two of its usual fields missing and nothing saying why.
        // It also decides how the conversation is continued: `agentId` for a
        // remote one, the returned `sessionKey` for a local one.
        ...(details.remote === true ? { remote: true, agentId: details.agentId } : {}),
        // A send to a party of a shared chat: whom it went to, by handle and
        // name, and when it reaches them if their request had ended. Its
        // payload carries no session key, so none is shown.
        ...(details.to !== undefined ? { to: details.to } : {}),
        ...(details.delivery !== undefined ? { delivery: details.delivery } : {}),
        // action=wait for a remote agent: when the wait ends, or null once closed.
        ...(details.repliesAllowedUntil !== undefined ? { repliesAllowedUntil: details.repliesAllowedUntil } : {}),
        // action=start that took its label from an ended session below: which,
        // the label that session keeps now, and what came with the position
        // from it and what did not, counted.
        ...(details.replaced !== undefined ? { replaced: details.replaced } : {}),
        // action=start whose label an ended session outside the caller's tree held: which, and its label now.
        ...(details.labelReleased !== undefined ? { labelReleased: details.labelReleased } : {}),
        // A start refused over a label another session holds: that session.
        ...(details.heldBy !== undefined ? { heldBy: details.heldBy } : {}),
        ...(details.tookOver !== undefined ? { tookOver: details.tookOver } : {}),
        ...(details.notMoved !== undefined ? { notMoved: details.notMoved } : {}),
        ...(details.locksReleased !== undefined ? { locksReleased: details.locksReleased } : {}),
        ...(details.lockWaitsLeft !== undefined ? { lockWaitsLeft: details.lockWaitsLeft } : {}),
        ...(details.timersPassed !== undefined ? { timersPassed: details.timersPassed } : {}),
        // action=start: the 64 KB warning on what it pinned, and a toolset's tools left out.
        ...(details.pins !== undefined ? { pins: details.pins } : {}),
        // action=start on a model outside routing the manager's brief names: it may bill per use; and a headline
        // cut to fit (`team-chat/runtime.ts`).
        ...warningOf(
          details.status === "accepted" ? passedOverHarnessNote : undefined,
          warning && details.status === "accepted" ? warning : undefined,
          details.warning,
        ),
      };
      const teamChatMessages = Array.isArray(details.teamChatMessages) ? details.teamChatMessages : [];
      return textResult(JSON.stringify(payload, null, 2), {
        ...payload,
        ...(teamChatMessages.length > 0 ? { teamChatMessages } : {}),
      });
    },
  };
}
