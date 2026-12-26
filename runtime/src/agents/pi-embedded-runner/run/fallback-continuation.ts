import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { isEngramAgentId } from "../../../engram/runtime-policy.js";
import { readFlowInputSource } from "../../../sessions/input-provenance.js";
import {
  buildSystemEntryMessage,
  normalizeSystemEntryMeta,
  type SystemEntryAgentMessage,
} from "../../../sessions/system-entry.js";
import { isMidTurnMessageCustomType } from "../../../sessions/transcript-records.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";
import type { ModelFallbackTransition } from "../../model-fallback.js";
import { isFailedAssistantMessage } from "../../session-transcript-repair.js";
import { stripSystemMessagePrefix } from "../../system-message-context.js";
import { continueAgentRun } from "./continue-agent-run.js";
import { TurnContinuationError } from "./continued-turn-error.js";
import { noteRunFallbackEntry } from "./fallback-entry-ledger.js";
import { SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE } from "./input-system-entry.js";

function formatModelRef(provider: string, model: string): string {
  return [provider.trim(), model.trim()].filter(Boolean).join("/");
}

function asMessageRecord(message: unknown): Record<string, unknown> | undefined {
  return message && typeof message === "object" && !Array.isArray(message)
    ? (message as Record<string, unknown>)
    : undefined;
}

function isCompletedAssistantBoundary(message: Record<string, unknown> | undefined): boolean {
  // A failed reply, or one cut off while still thinking, is no reply: the turn before it is still open.
  if (message?.role !== "assistant" || isFailedAssistantMessage(message)) {
    return false;
  }
  return !["error", "aborted", "toolUse"].includes(textFromUnknown(message.stopReason ?? ""));
}

/** The stamp on an isolated run's own prompt (`cron/isolated-agent/run.ts`, `gateway/server/hooks.ts`). */
const UNATTENDED_PROMPT_TOOLS: ReadonlySet<string> = new Set(["cron.isolated_agent", "gateway.hooks.agent"]);

/**
 * A message that joined the turn while it ran (`steering.ts`). Its row is hidden from pi's own screens only: after a
 * finished answer it is what the turn still has to answer. A runtime event joined the same way asks for no answer.
 */
function isJoinedMessage(message: Record<string, unknown>): boolean {
  return isMidTurnMessageCustomType(message.customType) && asMessageRecord(message.details)?.source !== "runtime";
}

function isActionableTurnInput(message: Record<string, unknown> | undefined): boolean {
  if (!message) {
    return false;
  }
  if (message.role === "toolResult") {
    return true;
  }
  if (message.role === "custom") {
    return message.display !== false || isJoinedMessage(message);
  }
  if (message.role !== "user") {
    return false;
  }
  const provenance = asMessageRecord(message.provenance);
  if (provenance?.kind !== "internal_system") {
    return true;
  }
  // A flow's message is platform input that IS the turn (#770): a replacement
  // model has it to act on, exactly as it did when the row read as the operator's.
  if (readFlowInputSource(provenance)) {
    return true;
  }
  // So is the prompt of a scheduled job's own run or a webhook's: stamped as the platform's, and all the replacement
  // model has to act on. A platform note in the same run brings its own provenance, without this stamp.
  if (typeof provenance.sourceTool === "string" && UNATTENDED_PROMPT_TOOLS.has(provenance.sourceTool)) {
    return true;
  }
  // A keyed typed system entry can itself be an intentional turn input
  // (inputSystemEntry). The fallback entry is excluded by identity below.
  return typeof message.idempotencyKey === "string" && message.idempotencyKey.trim().length > 0;
}

/**
 * The whole fallback-entry family for one run, from the current entry's key.
 *
 * Keys are `<runId>:model-fallback` and then `<runId>:model-fallback:<n>` for
 * each further transition of the same run, so one chain can leave several.
 * Derive the base only when it still ends in `:model-fallback`; anything else
 * is left alone and excludes exactly the key it was given.
 */
function fallbackEntryKeyBase(key: string | undefined): string | undefined {
  if (!key) {
    return undefined;
  }
  if (key.endsWith(FALLBACK_ENTRY_KEY_SUFFIX)) {
    return key;
  }
  const trimmed = key.replace(/:\d+$/, "");
  return trimmed.endsWith(FALLBACK_ENTRY_KEY_SUFFIX) ? trimmed : key;
}

const FALLBACK_ENTRY_KEY_SUFFIX = ":model-fallback";

/**
 * A model-fallback entry is never the turn's input. It is recognised by its
 * typed metadata while that survives, and by its stable key family after
 * history sanitisation removes `playerOneSystem` (the identity and the
 * internal-system provenance are what survive the provider seam).
 */
function isFallbackTransitionEntry(
  message: Record<string, unknown> | undefined,
  fallbackKeyBase: string | undefined,
): boolean {
  if (!message) {
    return false;
  }
  if (normalizeSystemEntryMeta(message.playerOneSystem)?.type === "model-fallback") {
    return true;
  }
  if (!fallbackKeyBase) {
    return false;
  }
  const key = message.idempotencyKey;
  if (typeof key !== "string") {
    return false;
  }
  if (key === fallbackKeyBase) {
    return true;
  }
  const ordinal = key.startsWith(`${fallbackKeyBase}:`) ? key.slice(fallbackKeyBase.length + 1) : undefined;
  return ordinal !== undefined && ordinal.length > 0 && /^\d+$/.test(ordinal);
}

/**
 * Is there real input in the current segment for the replacement model to act on?
 *
 * EVERY fallback entry of the run is excluded, not just the current one. When a
 * first candidate fails before the user turn is persisted, the second candidate
 * is refused here -- and the refusal writes its own fallback entry. Excluding
 * only the current key let that entry stand in as the turn for the third
 * candidate, which then dispatched a request carrying nothing but fallback
 * notices (measured on mai 2026-09-04; the "empty body" of shakedown F1).
 */
function hasActionableCurrentTurn(params: {
  messages: readonly unknown[];
  fallbackEntryIdempotencyKey?: string;
}): boolean {
  const fallbackKeyBase = fallbackEntryKeyBase(params.fallbackEntryIdempotencyKey);
  return currentSegment(params.messages).some(
    (message) => !isFallbackTransitionEntry(message, fallbackKeyBase) && isActionableTurnInput(message),
  );
}

/** The rows after the last finished reply. */
function currentSegment(messages: readonly unknown[]): Array<Record<string, unknown> | undefined> {
  const records = messages.map(asMessageRecord);
  return records.slice(records.findLastIndex(isCompletedAssistantBoundary) + 1);
}

/**
 * Whether a row the model is about to get holds the run's own prompt under another row's name. A reload drops the
 * types of the platform's rows, and for some providers joins neighbouring user rows into one that keeps only the later
 * row's stamp and key: a prompt with a fallback entry behind it then reads as that entry. The stored rows are each still
 * their own, so they say what the prompt is: an untyped row, or the typed entry the turn was started with. Joining keeps
 * the blocks apart, so the prompt is in the request when its own blocks are, whole.
 */
function carriesStoredPrompt(messages: readonly unknown[], stored: StoredTurn): boolean {
  const prompts = currentSegment(stored.messages).filter(
    (message) =>
      message?.role === "user" &&
      (!normalizeSystemEntryMeta(message.playerOneSystem) ||
        (typeof message.idempotencyKey === "string" && stored.inputKeys?.includes(message.idempotencyKey) === true)),
  );
  const rows = currentSegment(messages)
    .filter((message) => message?.role === "user")
    .map((message) => new Set(textBlocks(message?.content)));
  return prompts.some((prompt) => {
    const words = textBlocks(prompt?.content);
    return words.length > 0 && rows.some((row) => words.every((text) => row.has(text)));
  });
}

/** The session's own record of the turn, which keeps what a reload takes off the rows the model gets. */
export type StoredTurn = {
  messages: readonly unknown[];
  /** The keys of the typed entries the turn was started with (a timer's callback, the operator's answer). */
  inputKeys?: readonly string[];
};

/** A row's text blocks without what the platform puts around an entry's own words, in storage or for the model. */
function textBlocks(content: unknown): string[] {
  const blocks = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
  return blocks.flatMap((block) => {
    const text = typeof block === "string" ? block : asMessageRecord(block)?.text;
    const words =
      typeof text === "string"
        ? stripSystemMessagePrefix(text.replace(SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE, "")).trim()
        : "";
    return words ? [words] : [];
  });
}

export function stripTrailingFailedAssistantMessages(session: AgentSession): void {
  const messages = session.agent.state.messages;
  let keepCount = messages.length;
  while (keepCount > 0 && isFailedAssistantMessage(asMessageRecord(messages[keepCount - 1]))) {
    keepCount -= 1;
  }
  if (keepCount < messages.length) {
    // Keep provider failures in the durable transcript for diagnosis, but
    // remove the failed retry suffix from the next provider request.
    session.agent.state.messages = messages.slice(0, keepCount);
  }
}

function matchesFallbackTransition(params: {
  message: unknown;
  transition: ModelFallbackTransition;
  runId: string;
}): boolean {
  const message = asMessageRecord(params.message);
  const meta = normalizeSystemEntryMeta(message?.playerOneSystem);
  const data = meta?.data;
  return (
    message?.role === "user" &&
    meta?.type === "model-fallback" &&
    data?.runId === params.runId &&
    data?.attempt === params.transition.attempt &&
    data?.toProvider === params.transition.toProvider &&
    data?.toModel === params.transition.toModel
  );
}

function nextFallbackIdempotencyKey(
  sessionManager: SessionManager,
  runId: string,
  reservedEntries: readonly SystemEntryAgentMessage[] = [],
): string {
  const base = `${runId}:model-fallback`;
  const keys = new Set(
    [
      ...sessionManager
        .getEntries()
        .filter((entry) => entry.type === "message")
        .map((entry) => asMessageRecord(entry.message)?.idempotencyKey),
      ...reservedEntries.map((entry) => entry.idempotencyKey),
    ].filter((key): key is string => typeof key === "string"),
  );
  if (!keys.has(base)) {
    return base;
  }
  let ordinal = 2;
  while (keys.has(`${base}:${ordinal}`)) {
    ordinal += 1;
  }
  return `${base}:${ordinal}`;
}

function buildFallbackTransitionSystemEntry(params: {
  sessionManager: SessionManager;
  transition: ModelFallbackTransition;
  runId: string;
  reservedEntries?: readonly SystemEntryAgentMessage[];
  now?: number;
}): SystemEntryAgentMessage {
  const { transition } = params;
  const from = formatModelRef(transition.fromProvider, transition.fromModel);
  const to = formatModelRef(transition.toProvider, transition.toModel);
  const reason = transition.reason.trim();
  // Two framings, keyed on WHY the primary was replaced (#496). The operator's
  // own decision reads as a calm substitution at info severity; "Attempting
  // model fallback" on a deliberate ignore presented a WORKING substitution as
  // an outage. Faults keep the recovery framing byte for byte.
  const intent = transition.cause === "operator_intent";
  // The second line is a COMPLETE sentence owned by canon (ruling 25), never
  // composed here from the cause: "you've ignored X" printed for a switched-
  // off provider was that defect. Rows from before `detail` existed fall back
  // to the truthful label, which cannot narrate a provider switch as an ignore.
  const detail = transition.detail?.trim() || `${reason}: ${from}`;
  // Operator, 2026-08-21, verbatim: "it should simply say 'fallen back to the
  // model' and the explain should be a combination of the errors". The visible
  // line names the served model only; WHY and TO WHAT live in data (`why`,
  // `errors`, `trace`), the raw reason stays behind the disclosure (`reason`),
  // and operator intent keeps its one complete sentence (`detail`).
  return buildSystemEntryMessage({
    type: "model-fallback",
    severity: intent ? "info" : "warn",
    // Fault rows say only where the turn landed; operator-intent rows keep their
    // calm substitution sentence (#496: intent must never read as an outage).
    text: intent ? `Serving from ${to}. ${detail}.` : `Fallen back to ${to}.`,
    rollupKey: `${transition.fromProvider}:model-fallback`,
    data: {
      fromProvider: transition.fromProvider,
      fromModel: transition.fromModel,
      toProvider: transition.toProvider,
      toModel: transition.toModel,
      reason,
      ...(transition.cause ? { cause: transition.cause } : {}),
      ...(transition.detail ? { detail: transition.detail } : {}),
      // The explainer (operator, 2026-08-20): the walk as rows and the composed
      // why, both canon-owned, additive on the row so every renderer -- chat
      // card, models tool, CLI -- prints the same thing.
      ...(transition.trace ? { trace: transition.trace } : {}),
      ...(transition.why ? { why: transition.why } : {}),
      ...(transition.errors ? { errors: transition.errors } : {}),
      ...(transition.remedy ? { remedy: transition.remedy } : {}),
      runId: params.runId,
      attempt: transition.attempt,
    },
    idempotencyKey: nextFallbackIdempotencyKey(params.sessionManager, params.runId, params.reservedEntries),
    ...(params.now !== undefined ? { now: params.now } : {}),
  });
}

/**
 * Stage fallback entries on Pi's steering queue for a fresh prompt. Pi emits
 * the ordinary user first, then drains these entries before the provider call,
 * preserving both transcript order and the normal AgentSession.prompt path.
 */
export function stageFallbackTransitionSystemEntriesForPrompt(params: {
  session: AgentSession;
  sessionManager: SessionManager;
  transitions: readonly ModelFallbackTransition[];
  runId: string;
  now?: number;
}): SystemEntryAgentMessage[] {
  const stagedEntries: SystemEntryAgentMessage[] = [];
  const resolvedEntries: SystemEntryAgentMessage[] = [];

  for (const transition of params.transitions) {
    const stateMatch = params.session.agent.state.messages.findLast((message) =>
      matchesFallbackTransition({ message, transition, runId: params.runId }),
    ) as SystemEntryAgentMessage | undefined;
    if (stateMatch) {
      resolvedEntries.push(stateMatch);
      continue;
    }

    const stagedMatch = stagedEntries.findLast((message) =>
      matchesFallbackTransition({ message, transition, runId: params.runId }),
    );
    if (stagedMatch) {
      resolvedEntries.push(stagedMatch);
      continue;
    }

    const transcriptMatch = params.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message)
      .findLast((message) => matchesFallbackTransition({ message, transition, runId: params.runId })) as
      | SystemEntryAgentMessage
      | undefined;
    if (transcriptMatch) {
      params.session.agent.state.messages = [...params.session.agent.state.messages, transcriptMatch];
      resolvedEntries.push(transcriptMatch);
      continue;
    }

    const entry = buildFallbackTransitionSystemEntry({
      sessionManager: params.sessionManager,
      transition,
      runId: params.runId,
      reservedEntries: stagedEntries,
      ...(params.now !== undefined ? { now: params.now } : {}),
    });
    params.session.agent.steer(entry);
    stagedEntries.push(entry);
    resolvedEntries.push(entry);
  }

  if (resolvedEntries.length > 0) {
    noteRunFallbackEntry(params.runId);
  }
  return resolvedEntries;
}

type AppendFallbackTransitionParams = {
  session: AgentSession;
  sessionManager: SessionManager;
  transition: ModelFallbackTransition;
  runId: string;
  resumeFailedTurn?: boolean;
  now?: number;
};

/**
 * Append a fallback transition through the runner's live SessionManager, then
 * mirror the same message into the Agent's in-memory context. This preserves
 * the transcript parent chain and makes the entry available to the candidate
 * model before it continues the failed turn.
 */
export function appendFallbackTransitionSystemEntry(params: AppendFallbackTransitionParams): SystemEntryAgentMessage {
  const entry = appendOrReuseFallbackTransitionSystemEntry(params);
  // Written now or found from an earlier attempt of this run: either way the
  // run holds its entry, and the gateway must not write a second (#70).
  noteRunFallbackEntry(params.runId);
  return entry;
}

function appendOrReuseFallbackTransitionSystemEntry(params: AppendFallbackTransitionParams): SystemEntryAgentMessage {
  const { transition } = params;
  if (params.resumeFailedTurn) {
    stripTrailingFailedAssistantMessages(params.session);
  }
  const stateMatch = params.session.agent.state.messages.findLast((message) =>
    matchesFallbackTransition({ message, transition, runId: params.runId }),
  ) as SystemEntryAgentMessage | undefined;
  if (stateMatch) {
    return stateMatch;
  }

  const transcriptMatch = params.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message)
    .findLast((message) => matchesFallbackTransition({ message, transition, runId: params.runId })) as
    | SystemEntryAgentMessage
    | undefined;
  if (transcriptMatch) {
    // A compaction can omit the existing entry from the reconstructed model
    // context. Re-add it in memory without writing a duplicate transcript card.
    params.session.agent.state.messages = [...params.session.agent.state.messages, transcriptMatch];
    return transcriptMatch;
  }

  const entry = buildFallbackTransitionSystemEntry({
    sessionManager: params.sessionManager,
    transition,
    runId: params.runId,
    ...(params.now !== undefined ? { now: params.now } : {}),
  });

  params.sessionManager.appendMessage(entry);
  params.session.agent.state.messages = [...params.session.agent.state.messages, entry];
  return entry;
}

/**
 * Prepare the in-memory context for one fallback candidate. Engram keeps the
 * provider transition in diagnostics only: provider-controlled errors and
 * ordinary transition notices must never enter its isolated model context.
 */
export function prepareFallbackTransitionContext(params: {
  session: AgentSession;
  sessionManager: SessionManager;
  preDispatchFallbackTransition?: ModelFallbackTransition;
  fallbackTransition?: ModelFallbackTransition;
  runId: string;
  resumeFailedTurn: boolean;
  suppressModelContext: boolean;
}): SystemEntryAgentMessage | undefined {
  if (params.suppressModelContext) {
    if (params.resumeFailedTurn) {
      stripTrailingFailedAssistantMessages(params.session);
    }
    return undefined;
  }

  if (params.resumeFailedTurn) {
    if (params.preDispatchFallbackTransition) {
      appendFallbackTransitionSystemEntry({
        session: params.session,
        sessionManager: params.sessionManager,
        transition: params.preDispatchFallbackTransition,
        runId: params.runId,
        resumeFailedTurn: false,
      });
    }
    return params.fallbackTransition
      ? appendFallbackTransitionSystemEntry({
          session: params.session,
          sessionManager: params.sessionManager,
          transition: params.fallbackTransition,
          runId: params.runId,
          resumeFailedTurn: true,
        })
      : undefined;
  }

  const stagedFallbackEntries = stageFallbackTransitionSystemEntriesForPrompt({
    session: params.session,
    sessionManager: params.sessionManager,
    transitions: [params.preDispatchFallbackTransition, params.fallbackTransition].filter(
      (transition): transition is ModelFallbackTransition => transition !== undefined,
    ),
    runId: params.runId,
  });
  return params.fallbackTransition ? stagedFallbackEntries.at(-1) : undefined;
}

/**
 * Should the fallback continuation refuse to proceed because its typed system
 * entry is missing? The guard exists because a lost entry would replace user
 * prompts with generic placeholders, so a
 * continuation with a transition but no persisted entry must fail loudly.
 *
 * Suppression is the one legitimate no-entry state: Engram runs deliberately
 * keep model-change context out of their transcripts, so for them "no entry"
 * is the intended outcome, not a lost continuation -- and continueFailedTurn
 * accepts an undefined key for exactly that case. Before this exemption every
 * Engram fallback threw here structurally, which turned any transient primary
 * failure into "All models failed", a 24-hour safety cooldown and an
 * unconsolidated Memory Space (reported 2026-08-15; introduced 2026-07-21 in
 * 6fede8bb5, a week after the guard itself).
 */
export function fallbackContinuationEntryMissing(params: {
  fallbackTransition: ModelFallbackTransition | undefined;
  suppressModelContext: boolean;
  entry: Pick<SystemEntryAgentMessage, "idempotencyKey"> | undefined;
}): boolean {
  if (!params.fallbackTransition || params.suppressModelContext) {
    return false;
  }
  return !params.entry?.idempotencyKey;
}

/**
 * The whole resume-path sequence as one call: derive suppression from the
 * agent, prepare the transition context, and enforce the guard. Returns the
 * entry to continue with (undefined is the legitimate suppressed state) or
 * throws the guard error for a genuinely lost continuation.
 *
 * Exists so runEmbeddedAttempt carries no guard logic of its own: a
 * call site that combined these pieces itself could miss one condition, and an
 * inline recombination would be invisible to the
 * predicate's tests.
 */
export function prepareGuardedFallbackContinuation(params: {
  session: AgentSession;
  sessionManager: SessionManager;
  preDispatchFallbackTransition?: ModelFallbackTransition;
  fallbackTransition?: ModelFallbackTransition;
  runId: string;
  sessionAgentId: string;
}): SystemEntryAgentMessage | undefined {
  const suppressModelContext = isEngramAgentId(params.sessionAgentId);
  const entry = prepareFallbackTransitionContext({
    session: params.session,
    sessionManager: params.sessionManager,
    preDispatchFallbackTransition: params.preDispatchFallbackTransition,
    fallbackTransition: params.fallbackTransition,
    runId: params.runId,
    resumeFailedTurn: true,
    suppressModelContext,
  });
  if (
    fallbackContinuationEntryMissing({
      fallbackTransition: params.fallbackTransition,
      suppressModelContext,
      entry,
    })
  ) {
    throw new Error("Fallback continuation is missing its typed system entry");
  }
  return entry;
}

/** Continue an already-persisted turn without appending another user prompt. */
export async function continueFailedTurn(
  session: AgentSession,
  fallbackEntryIdempotencyKey?: string,
  /** The attempt's abort signal: once it aborts, a steer left queued does not start another call. */
  runAbortSignal?: AbortSignal,
  stored: StoredTurn = { messages: [] },
): Promise<void> {
  stripTrailingFailedAssistantMessages(session);
  const messages = session.agent.state.messages;
  // History sanitization removes playerOneSystem before the provider seam but
  // preserves the stable entry identity and internal-system provenance.
  const hasFallbackEntry =
    fallbackEntryIdempotencyKey === undefined ||
    messages.some((message) => {
      const record = asMessageRecord(message);
      const provenance = asMessageRecord(record?.provenance);
      return (
        record?.idempotencyKey === fallbackEntryIdempotencyKey &&
        record.role === "user" &&
        provenance?.kind === "internal_system"
      );
    });
  if (
    !hasFallbackEntry ||
    messages.length === 0 ||
    asMessageRecord(messages.at(-1))?.role === "assistant" ||
    !(hasActionableCurrentTurn({ messages, fallbackEntryIdempotencyKey }) || carriesStoredPrompt(messages, stored))
  ) {
    throw new TurnContinuationError(
      fallbackEntryIdempotencyKey
        ? "Fallback continuation requires its typed system entry and an actionable current turn"
        : "Failed-turn continuation requires an actionable current turn",
    );
  }

  await continueAgentRun(session, runAbortSignal);

  // AgentSession.prompt() waits for Pi's automatic retry chain after the core
  // Agent settles. AgentSession does not expose the same continuation wrapper,
  // although its runtime method is present, so mirror prompt() here.
  const waitForRetry = (
    session as unknown as {
      waitForRetry?: () => Promise<void>;
    }
  ).waitForRetry;
  if (typeof waitForRetry === "function") {
    await waitForRetry.call(session);
  }
}
