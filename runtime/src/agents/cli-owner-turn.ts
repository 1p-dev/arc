/**
 * Whether a model that runs as a program on this computer (`agents/cli-runner.ts`) may start for a turn, and what the
 * owner is told when it may not. Only the owner's own turn starts one. This check is its own: the tool gate and the
 * inside rule (`agents/tools/policy/`) never read it, so nothing here gives a turn a tool it would not otherwise have.
 */
import { isActiveSandboxModeValue } from "../canon/agent-local-resource-principal.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { type TurnOrigin, turnIsInside } from "../sessions/message-origin.js";
import { readSessionSharedChat } from "../sessions/session-origin.js";
import { listSharesForSession } from "../sharing/store.js";
import { cliOwnerRunDoor } from "./cli-owner-runs.js";
import { resolveAgentLocalResourcePrincipal } from "./policy/local-resource-principal.js";
import { resolveSandboxConfigForAgent } from "./sandbox/config.js";
import { isSharedChatKey, ownerTurnMayRunProgramIn } from "./tools/policy/inside-session.js";
import { type TurnOriginRun, readTurnOrigin } from "./turn-origin.js";

const log = createSubsystemLogger("agent/claude-cli");

/**
 * The turn a command-line run answers: the run's own fields, read as the embedded runner reads them
 * (`readTurnOrigin`), or the origin its caller already read and holds for the run.
 */
export type CliRunTurn = ({ run: Omit<TurnOriginRun, "sessionKey"> } | { origin: TurnOrigin }) & {
  /** The turn holds nobody's words but its sender's (no quoted, forwarded, thread or recent group text); unset: no. */
  ownersWordsOnly?: boolean;
  /** The message came from a group or channel chat, whatever its session key says. */
  sharedChat?: boolean;
};

/** Whether an origin is the owner's own, for this check: inside, and never a phone call, whoever's number it is. */
function originIsOwners(origin: TurnOrigin): boolean {
  return (
    origin.sessionRefused !== true &&
    origin.unreadable !== true &&
    origin.unverifiedReason === undefined &&
    turnIsInside(origin)
  );
}

function readOrigin(turn: CliRunTurn, sessionKey: string | undefined): TurnOrigin {
  return "origin" in turn ? turn.origin : readTurnOrigin({ ...turn.run, sessionKey });
}

/** Why a command-line run may not start for a turn. */
export type CliRunRefusal =
  /** The turn is not the owner's own: someone else's, a phone call's, or one that cannot be read. */
  | "not-owners"
  /**
   * The owner's turn where other people's words reach the program: in a group with anyone else's words in the turn,
   * a contact's chat, or one hosted for others.
   */
  | "others-chat"
  /** The agent has a sandbox, or no local standing here (`chatMayRunProgramsHere`). */
  | "sandboxed-agent";

/**
 * THE SANDBOX RULE, in one place: no chat of an agent that has a sandbox at all (`all` or `non-main`, the instance's
 * default counted) starts a program on this computer, which runs outside any sandbox: its main chat and the owner's
 * own turns included, since its visitors' files land in its own workspace. Nor does any chat of an agent with no
 * local standing here, or one the registry holds as sandboxed. A setting that cannot be read refuses.
 */
export function chatMayRunProgramsHere(params: { cfg: PlayerOneConfig | undefined; agentId: string }): boolean {
  try {
    const cfg = params.cfg ?? loadConfig();
    if (isActiveSandboxModeValue(resolveSandboxConfigForAgent(cfg, params.agentId).mode)) {
      return false;
    }
    return resolveAgentLocalResourcePrincipal(params.agentId) === "local";
  } catch {
    return false;
  }
}

/** What decides where only a marked program session may be resumed, given so a test can state it. Each may throw. */
export type CliSessionResumeDeps = {
  filesSharesOf: (sessionKey: string) => readonly unknown[];
  isSharedChat: (sessionKey: string) => boolean;
  loadConfig: () => PlayerOneConfig;
};

const defaultResumeDeps: CliSessionResumeDeps = {
  filesSharesOf: listSharesForSession,
  isSharedChat: readSessionSharedChat,
  loadConfig,
};

/** Whether this installation takes messages from outside into its chats: webhooks, or an OpenAI-compatible endpoint. */
function takesOutsideMessages(cfg: PlayerOneConfig): boolean {
  const endpoints = cfg.gateway?.http?.endpoints;
  return (
    cfg.hooks?.enabled === true ||
    endpoints?.chatCompletions?.enabled === true ||
    endpoints?.responses?.enabled === true
  );
}

/**
 * Whether a chat resumes only a program session this runtime started itself (`cliSessionIsMarked`): a group or channel
 * chat, a chat with a files share (the owner's own or one he joined, ended ones included), and every chat of an
 * installation that takes messages from outside (webhooks, `/v1`). Anything that cannot be read says yes.
 */
export function chatResumesOnlyMarkedSessions(
  sessionKey: string | undefined,
  cfg: PlayerOneConfig | undefined,
  deps: CliSessionResumeDeps = defaultResumeDeps,
): boolean {
  try {
    const key = sessionKey?.trim();
    if (key && (isSharedChatKey(key) || deps.isSharedChat(key) || deps.filesSharesOf(key).length > 0)) {
      return true;
    }
    return takesOutsideMessages(cfg ?? deps.loadConfig());
  } catch {
    return true;
  }
}

/** Chats whose owner was told their program starts fresh. In memory. */
const toldFreshStart = new Set<string>();

/** The owner's notice that a chat's program starts its conversation fresh, once per chat. */
export function cliFreshStartNotice(params: { agentName: string; chatTitle?: string }): string {
  const where = params.chatTitle ? ` in the chat "${params.chatTitle}"` : "";
  return (
    `The program that answers for ${params.agentName}${where} starts this conversation fresh, because its earlier ` +
    "session may hold other people's messages. Your files, your settings and the chat itself are unchanged."
  );
}

/**
 * The saved program session a command-line run resumes, or none to start fresh (`agents/cli-runner.ts`). A heartbeat in
 * its own session always starts fresh. Where a chat resumes only sessions this runtime started itself
 * (`chatResumesOnlyMarkedSessions`), an unmarked one is not resumed, and the owner is told once, where only he reads it.
 */
export function cliSessionToResume(params: {
  cliSessionId: string | undefined;
  marked: boolean;
  sessionKey: string | undefined;
  runId?: string;
  agentId: string;
  cfg: PlayerOneConfig | undefined;
  deps?: CliSessionResumeDeps;
}): string | undefined {
  const id = params.cliSessionId?.trim();
  if (!id) {
    return undefined;
  }
  if (cliOwnerRunDoor(params.runId)?.kind === "isolated-heartbeat") {
    return undefined;
  }
  if (params.marked || !chatResumesOnlyMarkedSessions(params.sessionKey, params.cfg, params.deps)) {
    return id;
  }
  const chatKey = params.sessionKey?.trim() ?? "";
  if (!toldFreshStart.has(chatKey)) {
    toldFreshStart.add(chatKey);
    void Promise.all([agentNameOf(params.agentId), chatTitleOf(params.sessionKey)])
      .then(async ([agentName, chatTitle]) => {
        const { notifyOperator } = await loadOperatorRegistry();
        await notifyOperator({
          message: cliFreshStartNotice({ agentName, chatTitle }),
          source: { kind: "agent", agentId: "system" },
          urgency: "normal",
        });
      })
      .catch((error: unknown) => {
        log.warn(`fresh-start notice not delivered: ${error instanceof Error ? error.name : "unknown"}`);
      });
  }
  return undefined;
}

/**
 * Why a command-line run may not start for this turn, or undefined when it may. The turn must be the owner's own: by
 * its origin (`turnIsInside`, a phone call never), or by the door that started the run, which marked it
 * (`agents/cli-owner-runs.ts`). Its agent must have no sandbox (`chatMayRunProgramsHere`). And it must let the
 * owner's turn start a program (`ownerTurnMayRunProgramIn`): never a chat hosted for somebody else or a contact's own
 * chat, and a group only when the turn holds his words alone. Anything missing or unreadable refuses.
 */
export function cliRunRefusalForTurn(params: {
  turn: CliRunTurn | undefined;
  sessionKey: string | undefined;
  runId?: string;
  agentId?: string;
  cfg?: PlayerOneConfig;
}): CliRunRefusal | undefined {
  const { turn, sessionKey } = params;
  try {
    if (!turn) {
      return "not-owners";
    }
    const door = cliOwnerRunDoor(params.runId);
    let owners: boolean;
    let ownersWordsOnly = turn.ownersWordsOnly === true;
    const isIsolatedSentrySession = sessionKey?.trim().toLowerCase().endsWith(":sentry") === true;
    const judgedSessionKey = door?.kind === "isolated-heartbeat" ? door.forSessionKey : sessionKey;
    if (door?.kind === "isolated-heartbeat") {
      // Judged as a heartbeat of the session it is for: the same fields, read there.
      owners = originIsOwners(readOrigin(turn, door.forSessionKey));
    } else if (isIsolatedSentrySession) {
      // A heartbeat's own `:sentry` session starts a program only under `sentry-runner.ts`'s live
      // `isolated-heartbeat` mark, so it always starts fresh and is judged against the session it is for.
      return "not-owners";
    } else if (door) {
      // A typed command, a spoken turn, a flow's question: the owner's words, by the door that started it.
      owners = true;
      ownersWordsOnly = true;
    } else {
      owners = originIsOwners(readOrigin(turn, sessionKey));
    }
    if (!owners) {
      return "not-owners";
    }
    const agentId = params.agentId?.trim() || (judgedSessionKey ? resolveAgentIdFromSessionKey(judgedSessionKey) : "");
    if (!agentId || !chatMayRunProgramsHere({ cfg: params.cfg, agentId })) {
      return "sandboxed-agent";
    }
    if (turn.sharedChat === true && !ownersWordsOnly) {
      return "others-chat";
    }
    if (judgedSessionKey?.trim() && !ownerTurnMayRunProgramIn(judgedSessionKey, { ownersWordsOnly })) {
      return "others-chat";
    }
    return undefined;
  } catch {
    return "not-owners";
  }
}

/** Whether a command-line run may start for this turn (`cliRunRefusalForTurn`). */
export function cliRunMayStartForTurn(params: Parameters<typeof cliRunRefusalForTurn>[0]): boolean {
  return cliRunRefusalForTurn(params) === undefined;
}

export { OUTSIDE_TURN_NO_ANSWER_MESSAGE } from "./outside-turn-text.js";

/** How long one notice to the owner covers an agent and model. */
const NOTICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** When the owner was last told, by agent and model. In memory: a restart may tell him again. */
const toldAt = new Map<string, number>();

let sessionLookupModule: Promise<typeof import("../gateway/session-utils.lookup.js")> | undefined;
let agentNameModule: Promise<typeof import("./agent-name.js")> | undefined;
let operatorRegistryModule: Promise<typeof import("../channels/operator/registry.js")> | undefined;

function loadSessionLookup() {
  sessionLookupModule ??= import("../gateway/session-utils.lookup.js").catch((err) => {
    sessionLookupModule = undefined;
    throw err;
  });
  return sessionLookupModule;
}

function loadAgentName() {
  agentNameModule ??= import("./agent-name.js").catch((err) => {
    agentNameModule = undefined;
    throw err;
  });
  return agentNameModule;
}

function loadOperatorRegistry() {
  operatorRegistryModule ??= import("../channels/operator/registry.js").catch((err) => {
    operatorRegistryModule = undefined;
    throw err;
  });
  return operatorRegistryModule;
}

/** The chat's own name as the owner sees it, never its key; none when it has no title. */
async function chatTitleOf(sessionKey: string | undefined): Promise<string | undefined> {
  if (!sessionKey) {
    return undefined;
  }
  try {
    const { loadSessionEntry } = await loadSessionLookup();
    const entry = loadSessionEntry(sessionKey).entry as
      | { title?: string | null; label?: string; displayName?: string }
      | undefined;
    const title = [entry?.title, entry?.label, entry?.displayName].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    return title?.trim();
  } catch {
    return undefined;
  }
}

async function agentNameOf(agentId: string): Promise<string> {
  try {
    const { resolveAgentName } = await loadAgentName();
    return resolveAgentName({} as never, agentId);
  } catch {
    return agentId;
  }
}

/** The last sentence of every such notice: what the owner can change. */
const NOTICE_REMEDY = "To have such messages answered, choose another model for that chat or agent.";

/**
 * The owner's notice that a model which runs as a program here did not answer a turn, and why. Names the agent, and
 * the chat by its title when it has one, never by its key.
 */
export function cliTurnRefusedNotice(params: {
  refusal: CliRunRefusal;
  agentName: string;
  chatTitle?: string;
  model: string;
}): string {
  const where = params.chatTitle ? ` in the chat "${params.chatTitle}"` : "";
  switch (params.refusal) {
    case "sandboxed-agent":
      return (
        `${params.agentName} has a sandbox, and ${params.model} runs as a program on this computer, outside ` +
        `any sandbox, so it didn't answer a message${where}. ${NOTICE_REMEDY}`
      );
    case "others-chat":
      return (
        `${params.agentName} had a message of yours to answer${where}, a chat where other people write too. ` +
        `${params.model} runs as a program on this computer, so it doesn't answer in such a chat. ${NOTICE_REMEDY}`
      );
    case "not-owners":
      return (
        `${params.agentName} had a message from someone other than you to answer${where}. ${params.model} runs as a ` +
        `program on this computer, and only you can use it there, so it didn't answer. ${NOTICE_REMEDY}`
      );
  }
}

/** Tells the owner, at most once a day for each agent and model. */
export function tellOwnerCliTurnRefused(params: {
  refusal: CliRunRefusal;
  agentId: string;
  sessionKey: string | undefined;
  provider: string;
  model: string | undefined;
  nowMs?: number;
}): void {
  const model = params.model ? `${params.provider}/${params.model}` : params.provider;
  const key = `${params.agentId}|${model}`;
  const now = params.nowMs ?? Date.now();
  const last = toldAt.get(key);
  if (last !== undefined && now - last < NOTICE_WINDOW_MS) {
    return;
  }
  toldAt.set(key, now);
  void Promise.all([agentNameOf(params.agentId), chatTitleOf(params.sessionKey)])
    .then(async ([agentName, chatTitle]) => {
      const { notifyOperator } = await loadOperatorRegistry();
      await notifyOperator({
        message: cliTurnRefusedNotice({ refusal: params.refusal, agentName, chatTitle, model }),
        source: { kind: "agent", agentId: "system" },
        urgency: "normal",
      });
    })
    .catch((error: unknown) => {
      log.warn(`cli turn notice not delivered: ${error instanceof Error ? error.name : "unknown"}`);
    });
}

/** When the owner was last told why his own turn got no answer, by agent and reason. In memory. */
const toldNoAnswerAt = new Map<string, number>();

/**
 * The reason the owner's own turn got no answer, where only he reads it: never in the chat, where others are. At most
 * once a day for each agent and reason, and never for a heartbeat, which he did not write.
 */
export function tellOwnerTurnGotNoAnswer(params: {
  reason: string;
  refusal: CliRunRefusal;
  agentId: string;
  sessionKey: string | undefined;
  heartbeat: boolean;
  nowMs?: number;
}): void {
  if (params.heartbeat) {
    return;
  }
  const key = `${params.agentId}|${params.refusal}`;
  const now = params.nowMs ?? Date.now();
  const last = toldNoAnswerAt.get(key);
  if (last !== undefined && now - last < NOTICE_WINDOW_MS) {
    return;
  }
  toldNoAnswerAt.set(key, now);
  void chatTitleOf(params.sessionKey)
    .then(async (chatTitle) => {
      const { notifyOperator } = await loadOperatorRegistry();
      const where = chatTitle ? `the chat "${chatTitle}"` : "one of your chats";
      await notifyOperator({
        message: `Your message in ${where} got no answer there. ${params.reason}`,
        source: { kind: "agent", agentId: "system" },
        urgency: "normal",
      });
    })
    .catch((error: unknown) => {
      log.warn(`no-answer notice not delivered: ${error instanceof Error ? error.name : "unknown"}`);
    });
}

/** Test seam: forget whom was told. */
export function resetCliTurnNoticesForTest(): void {
  toldAt.clear();
  toldNoAnswerAt.clear();
  toldFreshStart.clear();
}
