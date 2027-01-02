import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { getAcpRuntimeBackend } from "../../acp/runtime/registry.js";
import { resolveSessionStorePathForAcp } from "../../acp/runtime/session-meta.js";
import {
  HARNESSES,
  harnessDefinitionOf,
  type HarnessId,
  harnessKeyFileDelivery,
  harnessOwnModelOf,
  harnessOwnModelValue,
} from "../../canon/harnesses/index.js";
import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { findSessionEntriesByLabel, resolveStorePath } from "../../config/sessions.js";
import type { HarnessPoolScope } from "../../gateway/harness-pool/effective-pool.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readArcTeamEntryFromStore, writeArcTeam } from "../../sessions/arc-team-store.js";
import { decideArcStartTeam, parseArcStart, readArcTeamPlace } from "../../sessions/arc-team.js";
import { writeHarnessKeys } from "../../sessions/harness-keys-store.js";
import { turnProvenanceStamp } from "../../sessions/message-origin.js";
import { writePairedWith } from "../../sessions/paired-session-store.js";
import { isManagerRole } from "../../sessions/session-role.js";
import {
  isTeamChatStartLimitReached,
  recordTeamChatStart,
  startLoopLimitError,
  teamChatTurnChain,
} from "../../sessions/team-chat-turn-chain.js";
import {
  nextTeamChatWakeChain,
  normalizeTeamChatCausalChain,
  TEAM_CHAT_MAX_CAUSAL_HOPS,
} from "../../sessions/team-chat.js";
import { spawnAcpDirect } from "../acp-spawn.js";
import { keepStartAuto, type StartAutoAnswer, withoutAutoPick } from "../agent-harness/auto-before-start.js";
import { claimGatewayUnfencedWarning } from "../agent-harness/gateway-unfenced-warning.js";
import {
  hasOrdinaryHarnessComputerConsent,
  logOrdinaryHarnessComputerStart,
  ordinaryHarnessNeedsComputerReach,
} from "../agent-harness/ordinary-computer-consent.js";
import {
  asksForAutoRunOn,
  isAgentsOwnRoute,
  parseRequestedRunOn,
  resolveSessionStartTarget,
} from "../agent-harness/session-target-decision.js";
import { resolveHarnessAgentTarget } from "../agent-harness/start-target.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { harnessChatEffortRefusal } from "../harness-chat-model/chat-efforts.js";
import { type HarnessChatModels, harnessChatModels } from "../harness-chat-model/chat-models.js";
import { isHarnessModelRef } from "../harness-chat-model/model-ref.js";
import { harnessStartModelRef } from "../harness-chat-model/own-chat-models.js";
import type { HarnessPinGate } from "../harness-chat-model/pin-gate.js";
import { chooseHarnessChatSettings } from "../harness-chat-model/write.js";
import {
  type HarnessAgentUseDeps,
  harnessAgentUseRefusal,
  harnessTeammateStartRefusal,
  type ScheduledMakerDeps,
  scheduledHarnessTurnRefusal,
  sessionMayStartHarness,
} from "../harness-permissions/index.js";
import { askForAccess } from "../tools/permission-request-tool.js";
import { isOutsideTurnForGate } from "../tools/policy/outside-turn-gate.js";
import { startOutsideRouting } from "../tools/teammate-outside-routing.js";
import { arcStartPoolScope } from "./arc-start-pool-scope.js";
import { harnessStartNamedPoolRefusal } from "./harness-start-named-pool.js";
import { HARNESS_START_KEEPS_NO_HEADLINE } from "./headline-warnings.js";
import { type ResolvePairWithDeps, resolvePairWithTarget } from "./pair-with.js";
import { mayReachSession } from "./runtime-thread.js";
import { resolveSenderTurnOrigin } from "./sender-turn-origin.js";
import {
  recordHarnessKeyStart,
  resolveHarnessStartKeys,
  type HarnessKeyStartRecord,
  type HarnessStartKeys,
} from "./start-harness-keys.js";
import { teammateStartPoolScope } from "./start-pool-scope.js";
import {
  DEFAULT_START_PROJECT_DEPS,
  readStartProject,
  type StartProjectAnswer,
  type StartProjectDeps,
} from "./start-project.js";
import { resolveAgentChatToolContext, type AgentChatRuntimeOptions } from "./target.js";

/**
 * `teammate` start of a HARNESS AGENT (plan `harness-agents`, decision 2): an
 * agent that runs on a coding harness (Claude Code, Codex, Kimi Code or
 * OpenCode), started by naming it (`agentId`) as a worker in the tree, given a
 * directive (`message`), and judged by its result. Its harness is configured on
 * the agent, never chosen at the start, and it starts in its home, or in the
 * folder `folder` names inside it (`agent-harness/start-target.ts`), such as a
 * repository or worktree it made there.
 *
 * The spawn is the one ACP start (`acp-spawn.ts`): the harness is a persistent
 * chat under its starter, with the starter's project, reached by its label with
 * `teammate` send, reporting with `manager_respond` and returning its last
 * message to the starter when its turn ends, and stopped by `oc_subagents`
 * kill like any session below. What this adds is the arc's: its place in a
 * team, recorded inside the spawn's rollback.
 *
 * Who may start one is the harness rules' (`agents/harness-permissions/`): a
 * turn from inside the installation, by an agent whose tools include coding
 * harnesses. A model and an effort named for it pass the check every change of
 * a harness chat's passes (`harness-chat-model/write.ts`
 * `chooseHarnessChatSettings`): the model one of the agent's list, the effort
 * one of the levels that model takes, and the model a pin on the harness, so
 * it is allowed as a teammate start's is: the manager's arc brief counts as
 * being told (`tools/teammate-outside-routing.ts`, through the one gate,
 * `agents/agent-model-choice.ts`), and the pin writer's own check decides
 * (`agents/model-pin-approval.ts`), its one yes spent before the start, so two
 * starts at once cannot share it. Its first session starts with them.
 */

/** What a harness agent's start cannot take, and why, in the sentence the refusal gives. */
const NOT_FOR_A_HARNESS: Record<string, string> = {
  skills: "a harness loads no Arc skills; name what it must read in message",
  tools: "a harness brings its own tools",
  auto: "a harness's model is its agent's default, or the one you name with model",
  pinnedFiles: "a harness cannot hold pins; name the files it must read in message, by absolute path",
  pinnedText: "a harness cannot hold pins; put the text in message",
  preCompactionPins: "a harness cannot hold pins",
  postCompactionPins: "a harness cannot hold pins",
  compaction: "a harness compacts its own context",
  team: "a harness works in no core team",
  among: "a harness is named, never placed",
  sessionKey: "a harness session's key is made for it",
};

export type StartHarnessDeps = {
  spawn: typeof spawnAcpDirect;
  /** The inside rule for the starter's turn (`insideTurnDrives`); the real one when left out. */
  drives?: (sessionKey: string, runId: string | undefined) => boolean | Promise<boolean>;
  mayStartHarness: typeof sessionMayStartHarness;
  startOutsideRouting: typeof startOutsideRouting;
  arcTeams: {
    read: typeof readArcTeamEntryFromStore;
    write: typeof writeArcTeam;
  };
  /** The `keys` check and the record of them on the new session; the real ones when left out. */
  harnessKeys?: {
    resolve: HarnessStartKeys;
    write: typeof writeHarnessKeys;
    record?: HarnessKeyStartRecord;
  };
  /** The models and efforts the agent's new chat may use; `harnessChatModels` when left out. */
  models?: typeof harnessChatModels;
  /** The operator's rules on models kept out of automatic use; the routing store's when left out. */
  pinGate?: HarnessPinGate;
  /** What the scheduled-job rule reads of a job's maker; the cron store's and the start rule's when left out. */
  scheduled?: ScheduledMakerDeps;
  /** What the start's `project` is read against; the project store's when left out. */
  startProject?: StartProjectDeps;
  /** Optional `pairWith` target resolution and persistence overrides for tests. */
  pairWith?: { resolve?: ResolvePairWithDeps; write?: typeof writePairedWith };
  /** What the agent-use switch rule reads of a harness agent's account; the store's when left out. */
  agentUse?: HarnessAgentUseDeps;
  /** Whether a paired computer advertises `sidekick.process:open-keys`; the live ACP backend's lookup when left out. */
  computerSupportsOpenKeys?: (nodeId: string) => boolean;
  /** Optional auth profile store override for tests. */
  store?: AuthProfileStore;
  /** Optional override for raising an operator permission card when an ordinary agent needs computer consent. */
  askForAccess?: typeof askForAccess;
};

function defaultComputerSupportsOpenKeys(nodeId: string): boolean {
  return getAcpRuntimeBackend("arc")?.runtime.computerSupportsOpenKeys?.(nodeId) === true;
}

function defaultStartHarnessDeps(): StartHarnessDeps {
  return {
    spawn: spawnAcpDirect,
    mayStartHarness: sessionMayStartHarness,
    startOutsideRouting,
    arcTeams: {
      read: readArcTeamEntryFromStore,
      write: writeArcTeam,
    },
  };
}

type Answer = { status: string; error?: string } & Record<string, unknown>;

const refuse = (error: string, status = "error"): Answer => ({ status, error });

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const no = (answer: Answer) => ({ ok: false as const, answer });

/** The harness agent (or ordinary agent running on a harness) a start names, its home, and its start folder. */
type HarnessStartSubject = {
  agentId: string;
  harness: HarnessId;
  folder: string;
  home: string;
  start: string;
  machine: string | null;
  machineNodeId: string | null;
  /** True when the subject is an ordinary Arc agent running a chat on a harness. */
  isOrdinaryAgent?: true;
  /** Its agent's default effort, which a start that names none starts on where its model takes it. */
  defaultEffort: string | null;
  /** Its agent's default model was the operator's own choice, which stands as his yes for starts on it. */
  defaultModelByOperator: boolean;
  /** The operator's explicit `harness.models` allowlist on the agent row (empty when unnarrowed). */
  allowedModels: readonly string[];
};

function readSubject(
  args: Record<string, unknown>,
  redactLocations?: boolean,
): { ok: true; subject: HarnessStartSubject } | { ok: false; ordinaryAgentId?: string; answer: Answer } {
  const agentId = readText(args.agentId);
  const folder = readText(args.folder);
  const target = resolveHarnessAgentTarget({
    agentId,
    folder: folder || undefined,
    ...(redactLocations ? { redactLocations: true } : {}),
  });
  if (target.kind === "none") {
    return {
      ok: false,
      ordinaryAgentId: agentId,
      answer: refuse(`${agentId} runs on no coding harness, so start it without folder or keys. Nothing was started.`),
    };
  }
  if (target.kind === "refused") {
    return no(refuse(target.error));
  }
  const { agentId: id, harness, home, cwd, machine, row } = target.target;
  return {
    ok: true,
    subject: {
      agentId: id,
      harness,
      folder,
      home,
      start: cwd,
      machine: machine?.name ?? null,
      machineNodeId: machine?.nodeId ?? null,
      defaultEffort: row.effort,
      defaultModelByOperator: row.model !== null && row.modelSetBy === "operator",
      allowedModels: row.models,
    },
  };
}

/**
 * Where the session started, for the answer: its home and the folder, both
 * absolute, so a manager whose own roster does not list the agent can make a
 * worktree there and name it in a message. On a paired computer they are that
 * computer's, which this installation does not know, so only the computer is
 * named.
 */
function startedWhere(subject: HarnessStartSubject): Record<string, string> {
  return subject.machine === null ? { home: subject.home, folder: subject.start } : { machine: subject.machine };
}

/** `teammate` start naming a harness agent; the tool has already required `message` and `title`. */
export async function startHarnessTeammate(
  args: Record<string, unknown>,
  options: AgentChatRuntimeOptions,
  deps: StartHarnessDeps = defaultStartHarnessDeps(),
  /** Auto's answer for an ordinary agent, asked by the tool before the place was settled (`auto-before-start.ts`). */
  autoAnswer?: StartAutoAnswer,
): Promise<Answer> {
  let auto = autoAnswer;
  const starterKey = readText(options.agentSessionKey);
  const cfg = options.loadConfig?.() ?? options.config ?? loadConfig();
  const parsedRunOn = parseRequestedRunOn(args.runOn);
  if (!parsedRunOn.ok) {
    return refuse(parsedRunOn.error);
  }
  const requestedHarness = parsedRunOn.value;
  const askedAuto = asksForAutoRunOn(args.runOn);
  const senderOrigin = resolveSenderTurnOrigin(options);
  const hasTurnContext = Boolean(
    (options.operatorDeviceTurn?.runId ?? options.runId)?.trim() || options.operatorDeviceTurn?.origin,
  );
  const redactSignInLocations =
    options.sandboxed === true ||
    options.senderIsOwner === false ||
    ((hasTurnContext || senderOrigin.origin !== undefined) && isOutsideTurnForGate({ turnOrigin: senderOrigin }));
  const read = readSubject(args, redactSignInLocations);
  let subject: HarnessStartSubject;
  let preResolvedOrdinaryTarget:
    | Extract<Awaited<ReturnType<typeof resolveSessionStartTarget>>, { kind: "target" }>["target"]
    | undefined;
  let preResolvedFiling: ReturnType<typeof readStartProject> | undefined;
  let preResolvedProjectId: string | undefined;
  if (!read.ok) {
    if (!read.ordinaryAgentId) {
      return read.answer;
    }
    const filing = readStartProject(
      { raw: args.project, starterKey, targetAgentId: read.ordinaryAgentId },
      deps.startProject,
    );
    if (!filing.ok) {
      return refuse(filing.error, filing.status);
    }
    const effectiveProjectId =
      filing.projectId ??
      (() => {
        try {
          return (deps.startProject ?? DEFAULT_START_PROJECT_DEPS).sessionProject(starterKey)?.trim() || undefined;
        } catch {
          return undefined;
        }
      })();
    const folder = readText(args.folder);
    const requestedModel = readText(args.model) || auto?.model;
    const ordinaryDecision = await resolveSessionStartTarget({
      agentId: read.ordinaryAgentId,
      cfg,
      ...(folder ? { folder } : {}),
      ...(requestedHarness ? { requestedHarness } : {}),
      askedAuto,
      ...(requestedModel ? { requestedModel } : {}),
      ...(auto?.model ? { modelByAuto: true } : {}),
      arcPoolScope: await arcStartPoolScope({ agentId: read.ordinaryAgentId, starterKey, cfg, args, options }),
      spawnPoolScope: teammateStartPoolScope({
        agentId: read.ordinaryAgentId,
        starterKey,
        ...(effectiveProjectId ? { project: effectiveProjectId } : {}),
        harnessNamed: true,
        poolId: args.poolId,
      }),
      poolScope: teammateStartPoolScope({
        agentId: read.ordinaryAgentId,
        starterKey,
        ...(effectiveProjectId ? { project: effectiveProjectId } : {}),
        harnessNamed: requestedHarness !== undefined,
        poolId: args.poolId,
      }),
      forAgent: true,
      ...(redactSignInLocations ? { redactSignInLocations: true } : {}),
      ...(deps.store ? { store: deps.store } : {}),
    });
    if (ordinaryDecision.kind === "none" || ordinaryDecision.kind === "native") {
      return read.answer;
    }
    if (ordinaryDecision.kind === "refused") {
      return {
        ...refuse(
          ordinaryDecision.error,
          ordinaryDecision.code === "acp_disabled" || ordinaryDecision.code === "acp_harness_not_allowed"
            ? "forbidden"
            : "error",
        ),
        ...(ordinaryDecision.diagnostics?.length ? { diagnostics: ordinaryDecision.diagnostics } : {}),
      };
    }
    if (ordinaryDecision.autoPickPassedOver) {
      auto = withoutAutoPick(auto);
    }
    preResolvedOrdinaryTarget = ordinaryDecision.target;
    preResolvedFiling = filing;
    preResolvedProjectId = effectiveProjectId;
    subject = {
      agentId: ordinaryDecision.target.agentId,
      harness: ordinaryDecision.target.harness,
      folder,
      home: ordinaryDecision.target.home,
      start: ordinaryDecision.target.cwd,
      machine: ordinaryDecision.target.machine?.name ?? null,
      machineNodeId: ordinaryDecision.target.machine?.nodeId ?? null,
      isOrdinaryAgent: true,
      defaultEffort: null,
      defaultModelByOperator: false,
      allowedModels: [],
    };
  } else {
    subject = read.subject;
  }
  let harness: HarnessId = subject.harness;
  for (const [field, why] of Object.entries(NOT_FOR_A_HARNESS)) {
    if (args[field] !== undefined && !(field === "auto" && auto)) {
      return refuse(`${field} does not go with a harness agent: ${why}. Nothing was started.`);
    }
  }
  const runId = options.operatorDeviceTurn?.runId ?? options.runId;
  // Where the harness chat is filed (`start-project.ts`), resolved once after who-may-start checks pass and reused
  // below for keys and spawn.
  let cachedFiling: StartProjectAnswer | undefined = preResolvedFiling;
  const getFiling = (): StartProjectAnswer =>
    (cachedFiling ??= readStartProject(
      { raw: args.project, starterKey, targetAgentId: subject.agentId },
      deps.startProject,
    ));
  // Who may start one is the harness rules' (`harness-permissions/start.ts`).
  const startRefusal = await harnessTeammateStartRefusal(
    {
      starterKey,
      runId,
      cfg,
      ...(subject.isOrdinaryAgent ? {} : { agentId: subject.agentId }),
      ...(redactSignInLocations ? { redactLocations: true } : {}),
      resolveProject: getFiling,
    },
    deps,
  );
  if (startRefusal) {
    return refuse(startRefusal.error, startRefusal.status);
  }
  // The first task carries the starting turn's scheduled jobs, and its delivery asks the scheduled-job rule of them
  // (`harness-permissions/scheduled.ts`). Asked here first, so a start that task's delivery would refuse is refused,
  // never answered "accepted" with a harness that never gets its work (23 Nov 2026).
  const startingTurn = resolveSenderTurnOrigin({
    agentSessionKey: starterKey,
    runId: options.runId,
    operatorDeviceTurn: options.operatorDeviceTurn,
  });
  const scheduledRefusal = await scheduledHarnessTurnRefusal(
    {
      sessionKey: `agent:${subject.agentId}:acp:new`,
      origin: { ...startingTurn, passedOn: true },
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: starterKey,
        sourceTool: "teammate",
        ...turnProvenanceStamp(startingTurn),
      },
      cfg,
    },
    deps.scheduled,
  );
  if (scheduledRefusal) {
    return refuse(`${scheduledRefusal} Nothing was started.`, "forbidden");
  }
  // A start is a send of its first task, counted on the starting turn's chain as any send is:
  // a starter at the limit starts nothing, and the harness's first task answers the next hop.
  const limitStarterKey = starterKey
    ? resolveAgentChatToolContext({ ...options, config: cfg }).requesterSessionKey
    : "";
  const parentChain = teamChatTurnChain(limitStarterKey, normalizeTeamChatCausalChain(options.teamChatChain));
  // Missing or blank starter keys fail closed inside `isTeamChatStartLimitReached` (never treated as no limit).
  if (isTeamChatStartLimitReached(limitStarterKey)) {
    return {
      status: "error",
      code: "team_chat_causal_hop_limit",
      error: startLoopLimitError(),
      maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
      hopsRemaining: 0,
    };
  }
  const teamChatChain = nextTeamChatWakeChain(parentChain);

  // Its place in the arc, refused by shape and by the founding rule before anything exists.
  const arcStart = parseArcStart(args);
  if (!arcStart.ok) {
    return refuse(arcStart.message);
  }
  // An ordinary trusted agent's own harness chat keeps its lead and session-start rights.
  if (!subject.isOrdinaryAgent && isManagerRole(arcStart.value.role)) {
    return refuse("A harness is a worker: it cannot start sessions, so it cannot lead. Leave role out.");
  }
  const decided = decideArcStartTeam({
    team: arcStart.value.team,
    role: arcStart.value.role,
    manager: deps.arcTeams.read(starterKey) ?? undefined,
    managerInATeam: () => Boolean(readArcTeamPlace(starterKey, deps.arcTeams.read)?.team),
  });
  if (!decided.ok) {
    return refuse(decided.message);
  }
  const { founds, ...placed } = decided.value;
  // A new id founds a division that the session started for it leads, and a
  // harness agent leads nothing (`decideArcStartTeam`).
  if (!subject.isOrdinaryAgent && founds) {
    return refuse(
      `${placed.team} is neither your division nor the one you lead, so naming it founds a division, led by the session started for it as its manager, which a harness cannot be. Name your division, or leave arcDivision out. Nothing was started.`,
    );
  }

  // The keys it reads as files, checked against the harness's own grants before anything exists.
  // Where the harness chat is filed: the starter's project unless the start names another its own agent is linked to
  // and this harness agent works in (`start-project.ts`), refused before anything exists. The harness start rules
  // above have already passed: the project decides where the chat is filed, and nothing else.
  const filing = getFiling();
  if (!filing.ok) {
    return refuse(filing.error, filing.status);
  }
  const effectiveProjectId =
    preResolvedProjectId ??
    filing.projectId ??
    (() => {
      try {
        return (deps.startProject ?? DEFAULT_START_PROJECT_DEPS).sessionProject(starterKey)?.trim() || undefined;
      } catch {
        return undefined;
      }
    })();
  const startScope = teammateStartPoolScope({
    agentId: subject.agentId,
    starterKey,
    ...(effectiveProjectId ? { project: effectiveProjectId } : {}),
    harnessNamed: requestedHarness !== undefined,
    poolId: args.poolId,
  });
  const decidedTarget = preResolvedOrdinaryTarget
    ? preResolvedOrdinaryTarget
    : await (async () => {
        const requestedModel = readText(args.model);
        const targetDecision = await resolveSessionStartTarget({
          agentId: subject.agentId,
          arcPoolScope: await arcStartPoolScope({ agentId: subject.agentId, starterKey, cfg, args, options }),
          cfg,
          ...(subject.folder ? { folder: subject.folder } : {}),
          ...(requestedHarness ? { requestedHarness } : {}),
          askedAuto,
          ...(requestedModel ? { requestedModel } : {}),
          poolScope: startScope,
          forAgent: true,
          ...(redactSignInLocations ? { redactSignInLocations: true } : {}),
          ...(deps.store ? { store: deps.store } : {}),
        });
        if (targetDecision.kind === "refused") {
          return targetDecision;
        }
        if (targetDecision.kind === "native") {
          return {
            kind: "refused" as const,
            code: "native_arc_start_required",
            error: `${subject.agentId} is routed to run natively on Arc for this start, not on a coding harness. Nothing was started.`,
          };
        }
        return targetDecision.kind === "target" ? targetDecision.target : undefined;
      })();
  if (decidedTarget && "kind" in decidedTarget && decidedTarget.kind === "refused") {
    return {
      ...refuse(
        decidedTarget.error,
        decidedTarget.code === "acp_disabled" || decidedTarget.code === "acp_harness_not_allowed"
          ? "forbidden"
          : "error",
      ),
      ...("diagnostics" in decidedTarget && decidedTarget.diagnostics?.length
        ? { diagnostics: decidedTarget.diagnostics }
        : {}),
    };
  }
  const resolvedDecidedTarget = decidedTarget && !("kind" in decidedTarget) ? decidedTarget : undefined;
  const namedPoolRefusal = harnessStartNamedPoolRefusal({
    poolId: args.poolId,
    agentId: subject.agentId,
    harness: resolvedDecidedTarget?.harness ?? subject.harness,
    ordinaryAgent: subject.isOrdinaryAgent === true,
    starterKey,
    ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
    cfg,
    ...(deps.store ? { store: deps.store } : {}),
  });
  if (namedPoolRefusal) {
    return refuse(namedPoolRefusal);
  }
  if (resolvedDecidedTarget && (resolvedDecidedTarget.harness !== subject.harness || subject.isOrdinaryAgent)) {
    harness = resolvedDecidedTarget.harness;
    subject = { ...subject, harness };
    const { agentUse: agentUseDeps } = deps;
    const switchedAgentUse = await harnessAgentUseRefusal(
      {
        agentId: subject.agentId,
        harness,
        starterSessionKey: starterKey,
        ...(resolvedDecidedTarget.machine ? { machine: resolvedDecidedTarget.machine.name } : {}),
        ...(resolvedDecidedTarget.signInHome ? { signInHome: resolvedDecidedTarget.signInHome } : {}),
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(redactSignInLocations ? { redactLocations: true } : {}),
        origin: { passedOn: true },
      },
      ...(agentUseDeps ? [agentUseDeps] : []),
    );
    if (switchedAgentUse) {
      return refuse(`${switchedAgentUse} Nothing was started.`, "forbidden");
    }
  }
  if (subject.isOrdinaryAgent && resolvedDecidedTarget?.machine && ordinaryHarnessNeedsComputerReach(harness)) {
    const computer = resolvedDecidedTarget.machine;
    const harnessName = HARNESSES[harness].displayName;
    if (!hasOrdinaryHarnessComputerConsent({ agentId: subject.agentId, nodeId: computer.nodeId })) {
      const requesterId = resolveAgentIdFromSessionKey(starterKey);
      const asked = await (deps.askForAccess ?? askForAccess)({
        requesterId,
        targetId: subject.agentId,
        change: {
          kind: "harness-reach",
          from: "folder",
          to: "anything",
          machine: computer.name,
          harness,
          nodeId: computer.nodeId,
        },
        reason: `${harnessName} has no folder sandbox on ${computer.name}: ${subject.agentId} will run there without a sandbox and can change anything on ${computer.name}.`,
        sessionKey: starterKey,
        operatorDeviceTurn: options.operatorDeviceTurn ?? {
          sessionKey: starterKey,
          agentId: requesterId,
          runId,
          origin: startingTurn,
          turnAct: true,
        },
      });
      // The card above is the operator's and names the computer; this answer goes to whoever asked for the start.
      const computerName = redactSignInLocations ? "this computer" : computer.name;
      if (!asked.ok) {
        // The card's own reason is for callers who get computer names.
        const why = redactSignInLocations ? "The operator could not be asked." : asked.message;
        return refuse(
          `${harnessName} has no folder sandbox on ${computerName}, so ${subject.agentId} would run there without a sandbox and can change anything on ${computerName}. Nothing was started. ${asked.denial ? "Only the operator can approve this once in their own chat." : why}`,
          asked.denial ? "forbidden" : "error",
        );
      }
      return {
        status: "error",
        code: "operator_approval_required",
        permissionRequestId: asked.requestId,
        error: `${harnessName} has no folder sandbox on ${computerName}, so ${subject.agentId} would run there without a sandbox and can change anything on ${computerName}. Nothing was started. ${asked.alreadyAsked ? "An approval card is already waiting in this chat" : "An approval card has been posted in this chat"} for the operator to approve once; retry after approval.`,
      };
    }
    logOrdinaryHarnessComputerStart({
      agentId: subject.agentId,
      harness,
      machine: computer.name,
      nodeId: computer.nodeId,
    });
  }
  const paired = resolvePairWithTarget({ raw: args.pairWith, starterKey }, deps.pairWith?.resolve);
  if (!paired.ok) {
    return refuse(paired.error, paired.status);
  }
  const pairedTarget = paired.pair;
  let keys: Awaited<ReturnType<HarnessStartKeys>> = { ok: true, keys: [] };
  const keyDeps = deps.harnessKeys ?? {
    resolve: resolveHarnessStartKeys,
    write: writeHarnessKeys,
    record: recordHarnessKeyStart,
  };
  if (args.keys !== undefined) {
    // A harness agent is its own Vault recipient, by its id (lane D).
    keys = await keyDeps.resolve({
      keys: args.keys,
      harness: subject.agentId,
      starterKey,
      config: cfg,
      // Checked where the harness will read them, at every turn: the project its chat is filed under.
      ...(filing.projectId ? { projectId: filing.projectId } : {}),
    });
    if (!keys.ok) {
      return refuse(keys.error);
    }
  }
  const harnessKeys = keys.ok ? keys.keys : [];

  const namedModel = harnessStartModelRef(harness, readText(args.model));
  const namedEffort = readText(args.effort);
  const label = readText(args.label);
  if (label) {
    const storePath = resolveStorePath(cfg.session?.store, { agentId: subject.agentId });
    const holder = findSessionEntriesByLabel([{ agentId: subject.agentId, storePath }], label).find((r) => r.entry.acp);
    if (holder) {
      const { sessionKey: key, entry } = holder;
      const context = resolveAgentChatToolContext({ ...options, agentSessionKey: starterKey, config: cfg });
      if (!(await mayReachSession({ context, callerKey: context.requesterSessionKey, holderKey: key }))) {
        return refuse(`label already in use: ${label}`);
      }
      const title = entry.title?.trim() || sessionIndexGet(key)?.title?.trim() || entry.displayName?.trim();
      const halted = typeof entry.haltedAt === "number";
      const running = getAcpSessionManager().hasLiveTurn(key) || (!halted && entry.acp?.state === "running");
      const state = running ? "running" : halted ? "halted" : "idle";
      return refuse(
        `label already in use: ${label}. Coding session ${key}${title ? ` ("${title}")` : ""} holds it (${state}). Write to that session if the work is its own, or start with another label.`,
      );
    }
  }
  const routedModel =
    !namedModel && resolvedDecidedTarget?.switched && resolvedDecidedTarget.entryModel
      ? resolvedDecidedTarget.entryModel
      : "";
  const routedEffort =
    !namedEffort && !auto?.thinking && resolvedDecidedTarget?.switched && resolvedDecidedTarget.entryThinking
      ? resolvedDecidedTarget.entryThinking
      : "";
  // The harness's first task goes in as a plain `agent` call (`acp-spawn.ts`), not as a team-chat message, so there is
  // no record to hold a headline: a start that gave one is told it was not kept, and not refused.
  const headlineGiven = readText(args.headline) !== "";
  const routed = !requestedHarness && (resolvedDecidedTarget?.switched || resolvedDecidedTarget?.entryModel);
  // An ordinary agent's own route, and Auto's pick on any rule, were judged on the pool the spawn settles, so the model
  // list is read on that one too.
  const { entryRule } = resolvedDecidedTarget ?? {};
  const onOwnRoute = entryRule !== undefined && isAgentsOwnRoute(entryRule, subject.agentId);
  const onSpawnPool = subject.isOrdinaryAgent && (onOwnRoute || autoAnswer?.model !== undefined);
  const listScope = requestedHarness
    ? startScope
    : onSpawnPool
      ? teammateStartPoolScope({
          agentId: subject.agentId,
          starterKey,
          ...(effectiveProjectId ? { project: effectiveProjectId } : {}),
          harnessNamed: true,
          poolId: args.poolId,
        })
      : undefined;
  const start = async (): Promise<Answer> => {
    // Every start, a plain one included: the model it will run is checked whether it names one or runs the agent's
    // default (security review of lane I, M-1).
    const settings = await chooseStartSettings(
      {
        subject,
        cfg,
        model: namedModel || routedModel,
        effort: namedEffort || routedEffort,
        ...(!namedEffort && auto?.thinking ? { autoEffort: auto.thinking } : {}),
        ...(listScope ? { poolScope: listScope } : {}),
      },
      deps,
    );
    if (!settings.ok) {
      return refuse(settings.error);
    }
    const spawned = await deps.spawn(
      {
        task: readText(args.message),
        agentId: subject.agentId,
        // Always named: the account and model checks above are this harness's, so the spawn starts it or nothing.
        harness,
        ...(routed ? { harnessFromRouting: true as const } : {}),
        ...(resolvedDecidedTarget?.harnessChosenBy ? { harnessChosenBy: resolvedDecidedTarget.harnessChosenBy } : {}),
        ...(askedAuto ? { askedAuto: true as const } : {}),
        ...(subject.folder ? { cwd: subject.folder } : {}),
        ...(label ? { label } : {}),
        ...(readText(args.title) ? { title: readText(args.title) } : {}),
        ...(readText(args.description) ? { description: readText(args.description) } : {}),
        ...(settings.model ? { model: settings.model } : {}),
        ...(settings.model && routedModel
          ? auto?.model
            ? { modelInitiatedBy: "auto" as const }
            : {
                modelInitiatedBy: "rule" as const,
                ...(resolvedDecidedTarget?.entryRule ? { modelRule: resolvedDecidedTarget.entryRule } : {}),
              }
          : {}),
        ...(settings.effort ? { effort: settings.effort } : {}),
        ...(settings.effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
        ...(resolvedDecidedTarget?.ignoredRuleModel
          ? { ignoredRuleModel: resolvedDecidedTarget.ignoredRuleModel }
          : {}),
        ...(filing.projectId ? { projectId: filing.projectId } : {}),
      },
      {
        agentSessionKey: starterKey,
        sandboxed: options.sandboxed,
        operatorDeviceTurn: options.operatorDeviceTurn,
        teamChatChain,
        ...(subject.isOrdinaryAgent
          ? { senderIsOwner: options.senderIsOwner, ownerAuthoritySource: options.ownerAuthoritySource }
          : {}),
        afterCreate: async (sessionKey) => {
          if (auto) {
            const { storePath } = resolveSessionStorePathForAcp({ cfg, sessionKey });
            await keepStartAuto({ storePath, sessionKey, answer: auto, onHarness: true });
          }
          if ((placed.team || placed.role) && !(await deps.arcTeams.write({ sessionKey, ...placed }))) {
            throw new Error("The harness's team could not be recorded: the session store has no row for it.");
          }
          if (harnessKeys.length > 0 && !(await keyDeps.write({ sessionKey, keys: harnessKeys }))) {
            throw new Error("The harness's keys could not be recorded: the session store has no row for it.");
          }
          if (
            pairedTarget &&
            !(await (deps.pairWith?.write ?? writePairedWith)({
              sessionKey,
              partnerSessionKey: pairedTarget.sessionKey,
              pairedBy: starterKey,
            }))
          ) {
            throw new Error("The harness's pairing could not be recorded: the session store has no row for it.");
          }
        },
      },
    );
    if (spawned.status !== "accepted" || !spawned.childSessionKey) {
      return refuse(spawned.error ?? "The harness could not be started.", spawned.status);
    }
    recordTeamChatStart(limitStarterKey, spawned.childSessionKey);
    if (harnessKeys.length > 0) {
      // The durable audit row of the start, once the harness is on its way.
      await keyDeps
        .record?.({
          keys: harnessKeys,
          harness: subject.agentId,
          cwd: subject.start,
          starterKey,
          ...(filing.projectId ? { projectId: filing.projectId } : {}),
        })
        .catch(() => undefined);
    }
    const openKeys =
      subject.machineNodeId !== null
        ? (deps.computerSupportsOpenKeys ?? defaultComputerSupportsOpenKeys)(subject.machineNodeId)
        : false;
    const keyFileDelivery = harnessKeyFileDelivery({ harness, onComputer: subject.machine !== null, openKeys });
    const gatewayWarning =
      spawned.warning ??
      (deps.spawn !== spawnAcpDirect && resolvedDecidedTarget?.gatewayUnfenced
        ? (() => {
            const claim = claimGatewayUnfencedWarning({
              agentId: subject.agentId,
              harness,
              agentKind: subject.isOrdinaryAgent ? "ordinary" : "harness-folder",
              sessionKey: spawned.childSessionKey,
            });
            return claim.warnedNow ? claim.warning : undefined;
          })()
        : undefined);
    const warnings = [
      resolvedDecidedTarget?.passedOverHarnessNote,
      gatewayWarning,
      headlineGiven ? HARNESS_START_KEEPS_NO_HEADLINE : undefined,
    ].filter((part): part is string => Boolean(part));
    return {
      status: "accepted",
      sessionKey: spawned.childSessionKey,
      agentId: subject.agentId,
      harness,
      ...startedWhere(subject),
      ...(label ? { label } : {}),
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.effort ? { effort: settings.effort } : {}),
      ...(placed.team ? { arcDivision: placed.team } : {}),
      ...(placed.role ? { role: placed.role } : {}),
      ...(pairedTarget ? { pairedWith: pairedTarget.sessionKey } : {}),
      ...(harnessKeys.length > 0
        ? keyFileDelivery === "prompt"
          ? {
              keys: harnessKeys.map(({ itemId, label: keyLabel }) => ({
                item: `vault:{${itemId}}`,
                label: keyLabel,
                delivery: "prompt-header" as const,
              })),
              keysNote:
                harnessKeys.length === 1
                  ? 'No environment variable is set for this key on a paired computer for this harness: its file path arrives in the harness\'s prompt header ("Arc: your key files on this computer: ...") and changes when its process is reclaimed, idled out, stopped or restarted.'
                  : 'No environment variable is set for these keys on a paired computer for this harness: each file path arrives in the harness\'s prompt header ("Arc: your key files on this computer: ...") and changes when its process is reclaimed, idled out, stopped or restarted.',
            }
          : { keys: harnessKeys.map(({ itemId, env }) => ({ item: `vault:{${itemId}}`, env })) }
        : {}),
      ...(spawned.waiting ? { waiting: spawned.waiting } : {}),
      ...(spawned.note ? { note: spawned.note } : {}),
      ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
    };
  };
  if (!namedModel) {
    return await start();
  }
  const { result, warning } = await deps.startOutsideRouting(
    { action: "start", model: namedModel },
    { ...options, agentSessionKey: starterKey, config: cfg },
    start,
  );
  if (!warning || result.status !== "accepted") {
    return result;
  }
  // A model outside routing the manager's brief names may bill per use; the answer may hold a warning of its own.
  const own = typeof result.warning === "string" ? result.warning : "";
  return { ...result, warning: own ? `${warning} ${own}` : warning };
}

/**
 * For an own-sign-in harness (Antigravity CLI), `lastOffered` may be stale after a sign-in switch or a transient
 * partial list. If an explicit known model ref (e.g. `antigravity/claude-opus-5-5`) failed only because the cached
 * list omitted it — never because of an operator `harness.models` allowlist that excludes it, bad ref format, effort
 * suffix, or invalid effort — defer the availability check to the spawn's live session check
 * (`verifyOwnSignInPinnedModel`).
 */
function deferredOwnSignInStartChoice(params: {
  harness: string;
  models: HarnessChatModels;
  allowedModels: readonly string[];
  model: string;
  effort: string;
}):
  | { ok: true; model: string; effort?: string; effortFromAgentDefault?: true }
  | { ok: false; error: string }
  | undefined {
  const definition = harnessDefinitionOf(params.harness);
  if (!definition?.models.own || (params.models.source !== "harness" && params.models.source !== "agent")) {
    return undefined;
  }
  const raw = params.model.trim();
  if (!raw || !isHarnessModelRef(raw)) {
    return undefined;
  }
  const allowed = params.allowedModels.map((model) => harnessStartModelRef(params.harness, model));
  if (params.models.source === "agent" && !allowed.includes(raw)) {
    return undefined;
  }
  const value = harnessOwnModelValue(definition, raw);
  if (!value) {
    return undefined;
  }
  const known = harnessOwnModelOf(definition, value);
  if (!known || params.models.models.includes(raw)) {
    return undefined;
  }
  const knownLevels = [...known.levels];
  if (params.effort) {
    const effortRefusal = harnessChatEffortRefusal(
      {
        ...params.models,
        models: [...params.models.models, raw],
        efforts: { ...params.models.efforts, [raw]: knownLevels },
      },
      params.effort,
      raw,
    );
    if (effortRefusal) {
      return { ok: false, error: `${effortRefusal} Nothing was started.` };
    }
    return { ok: true, model: raw, effort: params.effort };
  }
  const agentEffort = params.models.agentDefaultEffort;
  if (agentEffort && knownLevels.includes(agentEffort)) {
    return { ok: true, model: raw, effort: agentEffort, effortFromAgentDefault: true as const };
  }
  return { ok: true, model: raw };
}

/**
 * The model and effort a harness agent's start names, checked as every change of its chats' is
 * (`chooseHarnessChatSettings`), against the list its new chat would offer: the model one of its list and allowed as
 * the pin writer allows an agent's pin (one the one rule lets run by itself, or one the operator said yes to, a card or
 * the told start's grant), the effort one of the levels that model takes. A start that names no model is held to the
 * same rule for the model it will run, its agent's default, so a default an agent set never carries a model past the
 * operator's rules; a default the operator set himself is his standing yes for starts on it (`modelSetBy`). A start that names no effort starts on its agent's default where the model takes it. The yes is
 * spent here, before the start, so two starts at once cannot share it.
 */
async function chooseStartSettings(
  params: {
    subject: HarnessStartSubject;
    cfg: PlayerOneConfig;
    model: string;
    effort: string;
    /** The level Auto chose: taken where the model takes it on this harness, else its default stands. */
    autoEffort?: string;
    poolScope?: HarnessPoolScope;
  },
  deps: StartHarnessDeps,
): Promise<
  { ok: true; model?: string; effort?: string; effortFromAgentDefault?: true } | { ok: false; error: string }
> {
  const sessionKey = `agent:${params.subject.agentId}:acp:start`;
  const models = await (deps.models ?? harnessChatModels)({
    cfg: params.cfg,
    sessionKey,
    harness: params.subject.harness,
    ...(params.poolScope ? { poolScope: params.poolScope } : {}),
  });
  if (!models) {
    return {
      ok: false,
      error: `${params.subject.agentId} runs on no coding harness this installation knows. Nothing was started.`,
    };
  }
  const autoEffort =
    params.autoEffort && !harnessChatEffortRefusal(models, params.autoEffort, params.model || undefined)
      ? params.autoEffort
      : "";
  const choice = chooseHarnessChatSettings({
    models,
    ...(params.model ? { model: params.model } : {}),
    effort: params.effort || autoEffort || null,
    initiatedBy: "agent",
    // The model it will run meets the operator's rules either way (review M-1): a named one always, the agent's default
    // unless the operator chose it himself, which stands as his yes for its starts (the ruling of 22 Nov 2026).
    gateEffective: !params.subject.defaultModelByOperator,
    ...(deps.pinGate ? { gate: deps.pinGate } : {}),
  });
  if (choice.kind !== "chosen") {
    if (choice.kind === "refused" && params.model) {
      const deferred = deferredOwnSignInStartChoice({
        harness: params.subject.harness,
        models,
        allowedModels: params.subject.allowedModels,
        model: params.model,
        effort: params.effort,
      });
      if (deferred) {
        return deferred;
      }
    }
    const message = choice.kind === "refused" ? choice.message : choice.refusal.message;
    return { ok: false, error: `${message} Nothing was started.` };
  }
  return {
    ok: true,
    ...(typeof choice.ref === "string" ? { model: choice.ref } : {}),
    ...(choice.effort ? { effort: choice.effort } : {}),
    ...(choice.effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
  };
}
