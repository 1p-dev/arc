/**
 * The gateway names a new chat itself, once, at the end of a run.
 *
 * WHY THIS EXISTS. Auto-titling used to happen in the browser: the chat page
 * started a whole agent run on a throwaway `agent:passthrough:auto-title:<uuid>`
 * key and listened to the global `agent` websocket stream for that run's text.
 * The 2026-08-21 broadcast-leak fix stopped publishing passthrough runs to
 * operator sockets, so from that day the hook heard nothing, timed out after
 * fifteen seconds and saved nothing. On tenant-1a2b3c4e, of the last two hundred
 * chats not one operator chat carried an `auto` title.
 *
 * It was fragile before it was broken, and that is the part worth not
 * rebuilding: it needed a tab open on the chat, every open tab raced to do it,
 * and it spent a whole agent run -- session, tools, transcript, reaper -- to get
 * eight words. The gateway already knows when a run ended and already owns the
 * title. So it titles the chat: one direct completion, no session, no tools, no
 * transcript row, no websocket frame.
 *
 * WHAT IT COSTS. Everything here is off the turn path. `scheduleAutoTitle` is
 * called after the terminal frame has gone out and does only synchronous
 * bookkeeping before returning; the transcript read is bounded at the head (see
 * `./transcript.ts`) and the model call is capped, queued and counted. A failure
 * is logged at verbose and never reaches the operator: a chat keeping the name
 * it already had is not an error worth a notice.
 */

import { resolveAgentDir } from "../../agents/agent-scope.js";
import { modelKey } from "../../agents/model-key.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { jobAccount, type ModelRef, type ThinkLevel } from "../../agents/model-selection.js";
import {
  resolveActivePoolForContext,
  sessionRowPoolInput,
  type ResolvedPoolRef,
} from "../../agents/routing/active-pool.js";
import { AUTO_TITLE_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { resolveRoute } from "../../agents/routing/router.js";
import { completeSimpleText } from "../../agents/simple-completion.js";
import { readSessionLastTurnUseContext } from "../../agents/turn-use-context-of-run.js";
import { runInTurnUseScope, runOutsideAnyTurn } from "../../agents/turn-use-scope.js";
import { loadConfig } from "../../config/config.js";
import { logVerbose } from "../../globals.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readSessionProjectIdStrict } from "../../projects/pool-read.js";
import { setAuthoritativeSessionTitle } from "../../sessions/session-title-authority.js";
import {
  AUTO_TITLE_PROMPT,
  cleanAutoTitle,
  gatherAutoTitleConversation,
  isAutoTitleScope,
  isConversationTitleable,
  isTitleEligibleForAutoTitle,
} from "./conversation.js";
import { type AutoTitleSessionRow, readAutoTitleSessionRow } from "./session-row.js";
import { readAutoTitleMessages } from "./transcript.js";

/**
 * How many titles may be in flight across the whole gateway.
 *
 * Ten helpers finishing together must not become ten provider calls at once, so
 * the rest queue. Two, because a title is never urgent and the queue drains in
 * seconds.
 */
const MAX_IN_FLIGHT = 2;

/**
 * How many times one chat may spend a model call before the gateway stops
 * trying. A provider that refuses this chat will refuse it again, and a chat
 * that quietly retried forever is a bill nobody can see.
 */
const MAX_ATTEMPTS_PER_SESSION = 3;

/** The wait after a failed attempt, multiplied by the attempt number. */
const BACKOFF_MS = 60_000;

/** The completion's own ceiling, matching the browser titler it replaces. */
const COMPLETION_TIMEOUT_MS = 15_000;

/**
 * The routing scope a title is resolved under.
 *
 * The Model Router has a "Chat titles" rule (`scope = auto-title`, see the UI's
 * routing scenarios), there so an operator can point this one-line task at a
 * cheap model. The browser titler reached it by running under a session key
 * whose scope segment was `auto-title`. There is no session here, so the titler
 * states the scope itself and asks the same decider every run asks. With no
 * such rule a title asks for the cheap model (the router's need table,
 * agents/routing/needs.ts, which owns the scope's name), each entry at its own
 * level.
 */
export { AUTO_TITLE_ROUTING_SCOPE };

/**
 * Room for a title and for whatever a model spends before its first visible
 * word. A title is a dozen tokens and a plain model stops there whatever the
 * ceiling is, so the headroom costs nothing; a ceiling sized to the title alone
 * is how a model that reasons first comes back with no text at all.
 *
 * No temperature is sent. It bought a title nothing, and a parameter a model
 * does not take is a refusal of the whole request: the runner sends none by
 * default for the same reason.
 */
const MAX_TOKENS = 512;

/**
 * How far down the router's chain one attempt goes.
 *
 * The "Chat titles" rule is a list because its first model may not be able to
 * serve this install, and a title that only ever asked the first one failed the
 * same way on every attempt until the ceiling, in silence (tenant-1a2b3c4e at
 * 0.3.248: the rule led with a model that produced nothing, its second would
 * have served). Three, so a broken rule costs three small calls and not the
 * whole catalogue.
 */
const MAX_MODELS_PER_ATTEMPT = 3;

const log = createSubsystemLogger("auto-title");

type SessionAttemptState = {
  /** Model calls spent on this chat in this process. */
  attempts: number;
  /** Epoch ms before which no further attempt is made. */
  nextAttemptAt: number;
  /** At most one attempt at a time per chat. */
  inFlight: boolean;
  /** Titled, or found permanently ineligible: never look again. */
  settled: boolean;
};

/**
 * How many chats this remembers before it forgets the finished ones.
 *
 * The record of a settled chat is only an optimization: forgetting it costs one
 * indexed point read at that chat's next run end, which then re-settles it. A
 * map that only ever grows is the part a gateway running for weeks cannot
 * afford, and tenants here carry thousands of sessions.
 */
const MAX_REMEMBERED_SESSIONS = 512;

const sessions = new Map<string, SessionAttemptState>();
const queue: string[] = [];
const queued = new Set<string>();
let inFlight = 0;

/** Test seam: the module's bounds are process-wide, so a test must be able to clear them. */
export function resetAutoTitleStateForTest(): void {
  sessions.clear();
  queue.length = 0;
  queued.clear();
  inFlight = 0;
}

/** Test seam: what the bounds currently hold, for assertions about queueing. */
export function readAutoTitleStateForTest(): {
  inFlight: number;
  queued: readonly string[];
  sessions: ReadonlyMap<string, SessionAttemptState>;
} {
  return { inFlight, queued: [...queue], sessions: new Map(sessions) };
}

function stateFor(sessionKey: string): SessionAttemptState {
  const existing = sessions.get(sessionKey);
  if (existing) {
    return existing;
  }
  if (sessions.size >= MAX_REMEMBERED_SESSIONS) {
    forgetSettledSessions();
  }
  const created: SessionAttemptState = { attempts: 0, nextAttemptAt: 0, inFlight: false, settled: false };
  sessions.set(sessionKey, created);
  return created;
}

/** Drop the chats that are done with. Never drops one mid-attempt. */
function forgetSettledSessions(): void {
  for (const [sessionKey, state] of sessions) {
    if (state.settled && !state.inFlight) {
      sessions.delete(sessionKey);
    }
  }
}

function isEnabled(): boolean {
  try {
    // Default on: a chat nobody named is worse than a title nobody asked for.
    return loadConfig().session?.autoTitle?.enabled !== false;
  } catch {
    return false;
  }
}

/**
 * Consider titling a chat, and return immediately.
 *
 * Everything decided here is decided from memory: the config, the key's shape
 * and this chat's own attempt record. The disk and the provider are only
 * reached once a slot is free, so the caller pays nothing but a map lookup.
 */
export function scheduleAutoTitle(params: { sessionKey: string | undefined }): void {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || !isAutoTitleScope(sessionKey) || !isEnabled()) {
    return;
  }
  const state = sessions.get(sessionKey);
  if (state?.settled || state?.inFlight) {
    return;
  }
  if (state && (state.attempts >= MAX_ATTEMPTS_PER_SESSION || Date.now() < state.nextAttemptAt)) {
    return;
  }
  if (queued.has(sessionKey)) {
    return;
  }
  queued.add(sessionKey);
  queue.push(sessionKey);
  pump();
}

function pump(): void {
  while (inFlight < MAX_IN_FLIGHT && queue.length > 0) {
    const sessionKey = queue.shift();
    if (!sessionKey) {
      break;
    }
    queued.delete(sessionKey);
    const state = stateFor(sessionKey);
    if (state.settled || state.inFlight) {
      continue;
    }
    state.inFlight = true;
    inFlight += 1;
    // A microtask, so NOTHING here -- not even the row's point read, which is
    // synchronous SQLite -- runs inside the run-end pass that scheduled it.
    // `scheduleAutoTitle` really does return after a map lookup.
    void Promise.resolve()
      // After the turn, for it: the title is judged as the turn it follows, so an outsider's chat is titled only on an
      // account that is on for other people's use (T-1207, the Plan Owner's ruling of 7 Dec).
      // The pump may title another chat than the run whose end called it, so it first leaves that run's scope: the
      // title's turn is its own chat's alone, never joined with whichever run kicked the queue (review P3-1).
      .then(() =>
        runOutsideAnyTurn(() =>
          runInTurnUseScope(readSessionLastTurnUseContext(sessionKey), () => titleSession(sessionKey, state)),
        ),
      )
      .catch((error) => {
        // Never throws into a run end. A chat keeps its old name, and says so
        // where an operator reads: bounded by the attempt ceiling, so at most
        // three lines a chat. The browser titler this replaced was dead for
        // four weeks because its failures went nowhere anybody looked.
        log.warn(`${sessionKey} failed: ${errorText(error)}`);
        noteFailure(state);
      })
      .finally(() => {
        state.inFlight = false;
        inFlight -= 1;
        // A chat that spent nothing and settled nothing -- the ordinary "still
        // too thin to name" outcome -- has a record identical to having none, so
        // it keeps none. Only chats that spent an attempt or reached an answer
        // are remembered, which is what keeps this map from tracking every chat
        // on the tenant.
        if (!state.settled && state.attempts === 0 && sessions.get(sessionKey) === state) {
          sessions.delete(sessionKey);
        }
        pump();
      });
  }
}

/**
 * Back off after a SPENT attempt, growing with the count so a provider that is
 * down is asked less often rather than on every run end. Only reached once
 * `attempts` has been incremented, so the wait is never zero.
 */
function noteFailure(state: SessionAttemptState): void {
  state.nextAttemptAt = Date.now() + BACKOFF_MS * Math.max(1, state.attempts);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `provider/model[@profileId]`, split at the first slash with `@profileId` preserved separately. */
function parseModelKey(key: string): { ref: ModelRef; profileId?: string } | undefined {
  const { model: bare, profile } = splitTrailingAuthProfile(key);
  const slash = bare.indexOf("/");
  if (slash <= 0 || slash === bare.length - 1) {
    return undefined;
  }
  const profileId = profile?.trim() || undefined;
  return {
    ref: { provider: bare.slice(0, slash).trim(), model: bare.slice(slash + 1).trim() },
    ...(profileId ? { profileId } : {}),
  };
}

/** One model a title may be written with, the level its route entry carries (a pick by need has one), and its credential. */
type TitleModel = { ref: ModelRef; thinking?: ThinkLevel; profileId?: string; allowedProfileIds?: readonly string[] };

/**
 * The models the Model Router gives a title, in its order: the primary, then
 * the rule's fallbacks, without repeats, up to `MAX_MODELS_PER_ATTEMPT`, each
 * with its entry's level.
 *
 * `undefined` stands for "the agent's own default model", and is the whole list
 * when the router cannot say.
 */
function resolveTitleModels(
  cfg: ReturnType<typeof loadConfig>,
  agentId: string | undefined,
  row?: Pick<AutoTitleSessionRow, "modelProvider" | "model" | "authProfileOverride">,
  poolScope?: { resolvedPool?: ResolvedPoolRef; poolId?: string; projectId?: string },
): (TitleModel | undefined)[] {
  try {
    // A title stays on the account its chat uses (agents/model-picks.ts): the
    // chat's own model and credential, and the chat is attended.
    const job = jobAccount({
      cfg,
      ...(agentId ? { agentId } : {}),
      ...(row ? { session: row } : {}),
      ...(poolScope?.resolvedPool ? { resolvedPool: poolScope.resolvedPool } : {}),
      ...(poolScope?.poolId ? { poolId: poolScope.poolId } : {}),
      ...(poolScope?.projectId ? { projectId: poolScope.projectId } : {}),
    });
    const route = resolveRoute({
      cfg,
      context: {
        ...(agentId ? { agentId } : {}),
        scope: AUTO_TITLE_ROUTING_SCOPE,
        ...(job ? { account: job.account } : {}),
        ...(poolScope?.resolvedPool ? { resolvedPool: poolScope.resolvedPool } : {}),
        ...(poolScope?.poolId ? { poolId: poolScope.poolId } : {}),
        ...(poolScope?.projectId ? { projectId: poolScope.projectId } : {}),
        attended: true,
      },
    });
    if (route.source === "none" && route.poolRefused) {
      return [];
    }
    const models: TitleModel[] = [];
    const seen = new Set<string>();
    const rawCandidates: Array<{ ref: ModelRef; profileId?: string } | undefined> = [
      route.primary
        ? { ref: route.primary, ...(route.primaryProfileId ? { profileId: route.primaryProfileId } : {}) }
        : undefined,
      ...route.fallbacks.map(parseModelKey),
    ];
    for (const candidate of rawCandidates) {
      if (!candidate?.ref.provider || !candidate.ref.model) {
        continue;
      }
      const key = `${candidate.ref.provider}/${candidate.ref.model}${candidate.profileId ? `@${candidate.profileId}` : ""}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const thinking = route.thinking?.[modelKey(candidate.ref.provider, candidate.ref.model)];
      const pinnedProfileId = candidate.profileId;
      const profileId =
        pinnedProfileId ??
        (route.authProfile && candidate.ref.provider === route.primary?.provider ? route.authProfile : undefined);
      models.push({
        ref: { provider: candidate.ref.provider, model: candidate.ref.model },
        ...(thinking ? { thinking } : {}),
        ...(profileId ? { profileId } : {}),
        ...(pinnedProfileId ? { allowedProfileIds: [pinnedProfileId] } : {}),
      });
      if (models.length >= MAX_MODELS_PER_ATTEMPT) {
        break;
      }
    }
    return models.length > 0 ? models : [undefined];
  } catch (error) {
    logVerbose(`auto-title: route not resolved: ${errorText(error)}`);
    return [undefined];
  }
}

async function titleSession(sessionKey: string, state: SessionAttemptState): Promise<void> {
  const row = readAutoTitleSessionRow(sessionKey);
  if (!row) {
    // No row yet. Nothing was spent and nothing is wrong: the chat may be
    // mid-creation, and the next run end asks again.
    return;
  }
  if (!isTitleEligibleForAutoTitle(row)) {
    // A person named it, or a machine already did. Nothing here will ever
    // change that, so stop looking at this chat.
    state.settled = true;
    return;
  }
  if (!row.transcriptPath) {
    // A row without a session id has no transcript to read yet. Same as above.
    return;
  }

  const conversation = gatherAutoTitleConversation(await readAutoTitleMessages(row.transcriptPath));
  if (!isConversationTitleable(conversation)) {
    // Too thin to summarize YET. Not an attempt: a chat that is three words old
    // at this run end may be a hundred at the next, and spending the ceiling on
    // waiting is how a chat ends up permanently unnamed.
    return;
  }

  state.attempts += 1;
  const cfg = loadConfig();
  const agentId = row.agentId;
  // One attempt walks the router's chain: a model that refuses the request or
  // answers with nothing hands over to the next, and only a chain with no
  // title at all is a failed attempt.
  const message = `${AUTO_TITLE_PROMPT}\n\n${conversation.prompt}`;
  const agentDir = resolveAgentDir(cfg, agentId);
  // Strict: a chat whose project cannot be read must not pass for one in the Default Project, paid from its pool.
  const projectId = readSessionProjectIdStrict(sessionKey);
  const resolvedPool = resolveActivePoolForContext({
    // The chat's row as stored, so the title's pool is the chat's own.
    ...sessionRowPoolInput(row.poolRow ?? row),
    agentId,
    ...(projectId ? { projectId } : {}),
  });
  // Pool settings that cannot be read end the attempt: the Default Pool resolved then only stands in for the chat's
  // own, and must not pay for its title.
  if (resolvedPool.storeUnavailableFenced) {
    throw new Error("the chat's account pool settings could not be read");
  }
  const activePoolId = resolvedPool.source === "default" ? undefined : resolvedPool.poolId;
  const resolvedPoolRef = { poolId: resolvedPool.poolId, source: resolvedPool.source };
  const poolScope = {
    resolvedPool: resolvedPoolRef,
    ...(activePoolId ? { poolId: activePoolId } : {}),
    ...(projectId ? { projectId } : {}),
  };
  const outcomes: string[] = [];
  let title: string | null = null;
  for (const titleModel of resolveTitleModels(cfg, agentId, row, poolScope)) {
    const modelRef = titleModel?.ref;
    const named = modelRef ? `${modelRef.provider}/${modelRef.model}` : "the agent's default model";
    try {
      const generated = await completeSimpleText({
        message,
        cfg,
        agentId,
        agentDir,
        ...(modelRef ? { modelRef } : {}),
        ...(titleModel?.thinking ? { thinking: titleModel.thinking } : {}),
        ...(titleModel?.profileId ? { profileId: titleModel.profileId } : {}),
        ...(titleModel?.allowedProfileIds ? { allowedProfileIds: titleModel.allowedProfileIds } : {}),
        resolvedPool: resolvedPoolRef,
        ...(activePoolId ? { poolId: activePoolId } : {}),
        ...(projectId ? { projectId } : {}),
        maxTokens: MAX_TOKENS,
        timeoutMs: COMPLETION_TIMEOUT_MS,
        throwOnProviderError: true,
        logLabel: "auto-title",
      });
      title = generated ? cleanAutoTitle(generated) : null;
      if (title) {
        break;
      }
      outcomes.push(`${named}: no usable text`);
    } catch (error) {
      outcomes.push(`${named}: ${errorText(error)}`);
    }
  }
  if (!title) {
    log.warn(
      `${sessionKey} got no title (attempt ${state.attempts} of ${MAX_ATTEMPTS_PER_SESSION}): ${outcomes.join("; ")}`,
    );
    noteFailure(state);
    return;
  }
  if (outcomes.length > 0) {
    // Titled, but not by the model the rule leads with. Said where an operator
    // reads, once per titled chat: the rule's order is their choice, and a
    // first model that never serves is something only this line can tell them.
    log.warn(`${sessionKey} titled by a fallback after ${outcomes.join("; ")}`);
  }

  // The one title authority. Its own provenance guard is what makes this safe
  // to run against a chat a person renamed a millisecond ago: a write onto a
  // `user` or `auto` title is refused there, not here.
  const result = await setAuthoritativeSessionTitle({ sessionKey, agentId, title, source: "auto" });
  if (result.state === "missing") {
    // No row to title. The chat may be mid-creation; let a later run end retry.
    noteFailure(state);
    return;
  }
  state.settled = true;
}
