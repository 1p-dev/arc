import { runOutsideAnyTurn } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { safeFailureMessage } from "../logging/safe-failure-message.js";
import { PROBE_DEADLINE_MS, PROBE_QUESTIONS, PROBE_STATE } from "./probe-question.js";
import { judge, productionDeps, type JudgeServiceDeps } from "./service.js";
import { JudgementError, type JudgementFailureKind } from "./types.js";

/**
 * The Test button on Admin > Decision Models: ONE real call to ONE decision
 * model, through the judge's own path (the account the judge would choose, its
 * key, the adapter), with nothing else added to it.
 *
 * The cheapest primitive on a fixed, tiny prompt: a single noul question whose
 * answer is plainly yes. The call pins the model, so it never falls back to
 * another (a test of one model that quietly answered from a second would prove
 * nothing), and it makes one attempt (`retries: false`), so a failure is the
 * provider's own and the latency is one request's. The deadline is short: an
 * interactive button should say "timed out" in seconds.
 *
 * The result is for a browser. A key never reaches it: the key the judge
 * resolved is struck out of every message, the secret patterns after it, and
 * every URL in a message loses its query and fragment, which is where a
 * provider that takes its key in the address carries it.
 */

export type JudgementProbeResult =
  | {
      ok: true;
      provider: string;
      /** The model that served the request: a vendor may resolve an alias. */
      model: string;
      latencyMs: number;
      /** The model's probability that the statement is true; the statement is. */
      yes: number;
    }
  | {
      ok: false;
      provider: string;
      model: string;
      /** The judge's failure kind; `unknown` for a failure that is not one of them. */
      kind: JudgementFailureKind | "unknown";
      /** The provider's own words (or the judge's), with every key and key-bearing URL part struck out. */
      message: string;
      latencyMs: number;
    };

export async function probeJudgementModel(
  params: { provider: string; model: string; cfg?: PlayerOneConfig; agentDir?: string },
  /** Seams a test replaces; production uses the judge's own. */
  base: JudgeServiceDeps = productionDeps(params),
): Promise<JudgementProbeResult> {
  const keys = new Set<string>();
  const deps: JudgeServiceDeps = {
    ...base,
    // The one call this makes is the test's own.
    recheckBilling: undefined,
    resolveApiKey: async (provider, profileId, use) => {
      const key = await base.resolveApiKey(provider, profileId, use);
      if (key) {
        keys.add(key);
      }
      return key;
    },
  };
  // The id the judge would send for this row, as it does for the operator's pick.
  const dispatchModel = (deps.dispatchModelId ?? ((_provider, model) => model))(params.provider, params.model);
  const started = deps.now();
  try {
    // Test on the Decision Models page, the operator's own, for no turn (T-1207), as the embedding probe is.
    const result = await runOutsideAnyTurn(() =>
      judge(
        {
          state: PROBE_STATE,
          questions: PROBE_QUESTIONS,
          model: `${params.provider}/${dispatchModel}`,
          cfg: params.cfg,
          agentDir: params.agentDir,
          deadlineMs: PROBE_DEADLINE_MS,
          retries: false,
        },
        deps,
      ),
    );
    const answer = result.answers.probe;
    if (answer?.type !== "noul") {
      return {
        ok: false,
        provider: params.provider,
        model: params.model,
        kind: "bad_response",
        message: "the model answered without the yes or no the test asked for",
        latencyMs: result.latencyMs,
      };
    }
    return { ok: true, provider: result.provider, model: result.model, latencyMs: result.latencyMs, yes: answer.noul };
  } catch (error) {
    const known = error instanceof JudgementError;
    const raw = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      provider: params.provider,
      model: params.model,
      kind: known ? error.kind : "unknown",
      message: safeFailureMessage(raw, { keys }),
      latencyMs: deps.now() - started,
    };
  }
}
