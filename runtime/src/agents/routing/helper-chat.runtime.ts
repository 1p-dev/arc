/**
 * A helper job's chat route: one plain prompt to a chat model, walking the
 * routed chain when an entry fails. Search ranking was its first job; browser
 * locate is the second. Each job brings its prompt, its reader for the answer,
 * its deadline and its name in the failure reasons ("the ranker").
 *
 * A `*.runtime.ts` boundary, loaded with a dynamic import only when a helper
 * job runs (runtime/AGENTS.md, lazy loading).
 */

import { isChainEntryThinkingLevel } from "../../canon/chain-entry.js";
import { pickEffort } from "../../catalog/curated-models.js";
import { loadConfig } from "../../config/config.js";
import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { resolveEffectiveEffortSpec } from "../providers/delegated-effort.js";
import { completeSimpleText } from "../simple-completion.js";
import { type HelperAttempt, type HelperChoice, type HelperEntry, helperEntryName } from "./helper-model.js";
import { resolveHelperPoolScope, type HelperModelContext } from "./helper-model.runtime.js";
import { pickedAccountForHelper } from "./helper-picked-account.js";

export function reasonOf(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim() || fallback;
}

/** Milliseconds as the failure reasons say them: `7 s`, `2.5 s`. */
export function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))} s`;
}

/**
 * A hard stop at `ms`, in case a transport ignores its own deadline: it stops
 * waiting for the request already running and fails with the reason the job
 * shows ("the ranker did not answer within 7 s").
 */
export async function answerWithin<T>(pending: Promise<T>, ms: number, noun: string): Promise<T> {
  try {
    return await withTimeout(() => pending, { timeoutMs: ms, label: noun });
  } catch (error) {
    if (TimeoutError.is(error)) {
      throw new Error(`${noun} did not answer within ${seconds(ms)}`, { cause: error });
    }
    throw error;
  }
}

/** The level `pickEffort` runs a catalogued model at; none for a model the
 *  catalogue does not grade, which then runs at its provider's default. */
function pickedEffort(entry: HelperEntry): string | undefined {
  const spec = resolveEffectiveEffortSpec({ provider: entry.provider, modelId: entry.model });
  return spec ? pickEffort(spec) : undefined;
}

export type HelperChatOptions<T> = {
  message: string;
  /** The answer read, or null when it cannot be read. */
  read: (text: string) => T | null;
  deadlineMs: number;
  /** What an entry with a next one leaves of the deadline for its successor. */
  nextEntryReserveMs: number;
  /** The token budget for an entry at its level. */
  maxTokens: (level: string | undefined) => number;
  /** The job's name in a failure reason: "the ranker". */
  noun: string;
  logLabel: string;
};

export type HelperChatRun<T> =
  | (HelperEntry & {
      ok: true;
      value: T;
      latencyMs: number;
      inputTokens?: number;
      outputTokens?: number;
      attempts?: HelperAttempt[];
    })
  | { ok: false; reason: string; latencyMs: number; attempts: HelperAttempt[] };

/**
 * The chat route walks the routed chain: an entry that fails (an empty or
 * reasoning-only answer, an unreadable one, a provider error, a timeout) hands
 * over to the next. An entry with a next one gets what is left of the one
 * deadline less the reserve, so its timeout still leaves the next time to
 * answer; the last entry gets whatever remains, and an entry the reserve leaves
 * no time for is passed over (#841). Each entry gets the token budget its level
 * needs. Every entry that failed is returned with its reason, for the log.
 *
 * An entry that names no account is asked on the one a person picked for the
 * chat first (`helper-picked-account.ts`), then, when that call fails with time
 * left, as without a pick. A routing rule for the job chooses its own account.
 */
export async function runHelperChatChain<T>(
  ctx: HelperModelContext,
  choice: HelperChoice,
  opts: HelperChatOptions<T>,
): Promise<HelperChatRun<T>> {
  const now = ctx.now ?? Date.now;
  const started = now();
  const poolScope = resolveHelperPoolScope(ctx);
  const chain: HelperEntry[] = [
    {
      provider: choice.provider,
      model: choice.model,
      ...(choice.level ? { level: choice.level } : {}),
      ...(choice.profileId ? { profileId: choice.profileId } : {}),
      ...(choice.allowedProfileIds ? { allowedProfileIds: choice.allowedProfileIds } : {}),
    },
    ...(choice.next ?? []),
  ];
  const attempts: HelperAttempt[] = [];
  for (const [index, entry] of chain.entries()) {
    const isLast = index === chain.length - 1;
    const remainingMs = opts.deadlineMs - (now() - started);
    const budgetMs = isLast ? remainingMs : remainingMs - opts.nextEntryReserveMs;
    if (budgetMs <= 0) {
      continue;
    }
    // The entry's own level; with none, the catalogue's quickest setting for
    // the model (`pickEffort`, the rule a pick by need runs at).
    const level = entry.level ?? pickedEffort(entry);
    const tried: HelperEntry = { provider: entry.provider, model: entry.model, ...(level ? { level } : {}) };
    let usage: { input: number; output: number } | undefined;
    let reason: string;
    const entryStarted = now();
    const send = (account: Pick<HelperEntry, "profileId" | "allowedProfileIds">, timeoutMs: number) =>
      answerWithin(
        completeSimpleText({
          message: opts.message,
          cfg: ctx.config ?? loadConfig(),
          agentId: ctx.agentId,
          agentDir: ctx.agentDir,
          modelRef: { provider: entry.provider, model: entry.model },
          ...(account.profileId ? { profileId: account.profileId } : {}),
          ...(account.allowedProfileIds ? { allowedProfileIds: account.allowedProfileIds } : {}),
          ...(poolScope.poolId ? { poolId: poolScope.poolId } : {}),
          ...(poolScope.projectId ? { projectId: poolScope.projectId } : {}),
          ...(level && isChainEntryThinkingLevel(level) ? { thinking: level } : {}),
          maxTokens: opts.maxTokens(level), // secret-scan-ok: a token budget
          timeoutMs,
          throwOnProviderError: true,
          logLabel: opts.logLabel,
          onUsage: (reported) => {
            usage = reported;
          },
        }),
        // A hard stop in case the transport ignores its abort signal: a little
        // past the budget for the last entry, and on it for an entry with a
        // next one, whose reserve is the next entry's.
        isLast ? timeoutMs + 500 : timeoutMs,
        opts.noun,
      );
    const picked =
      choice.step === "rule" || entry.profileId ? undefined : pickedAccountForHelper(ctx, entry, poolScope.poolId);
    try {
      let text: string | null;
      try {
        text = await send(picked ? { profileId: picked, allowedProfileIds: [picked] } : entry, budgetMs);
      } catch (error) {
        const leftMs = budgetMs - (now() - entryStarted);
        if (!picked || leftMs <= 0) {
          throw error;
        }
        attempts.push({ ...tried, reason: reasonOf(error, `${opts.noun} failed`) });
        text = await send(entry, leftMs);
      }
      const value = text ? opts.read(text) : null;
      if (value !== null) {
        return {
          ok: true,
          value,
          ...tried,
          latencyMs: now() - started,
          ...(usage ? { inputTokens: usage.input, outputTokens: usage.output } : {}), // secret-scan-ok: token counts
          ...(attempts.length > 0 ? { attempts } : {}),
        };
      }
      // No text but tokens spent: the model reasoned and never answered.
      reason = text
        ? `${opts.noun}'s answer could not be read`
        : usage && usage.output > 0
          ? `${opts.noun} model returned only reasoning`
          : `${opts.noun} answered with nothing`;
    } catch (error) {
      reason =
        now() - entryStarted >= budgetMs
          ? `${opts.noun} did not answer within ${seconds(budgetMs)}`
          : reasonOf(error, `${opts.noun} failed`);
    }
    attempts.push({ ...tried, reason });
  }
  const last = attempts[attempts.length - 1];
  return {
    ok: false,
    // Named when the chain had more than one entry, so the reason says which
    // entry the job gave up on.
    reason:
      chain.length > 1 && last ? `${last.reason} (${helperEntryName(last)})` : (last?.reason ?? `${opts.noun} failed`),
    latencyMs: now() - started,
    attempts,
  };
}
