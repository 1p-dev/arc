import type { JudgementQuestions } from "../canon/judgement-contract.js";
import type { PlayerOneConfig } from "../config/config.js";
import { redactSensitiveText } from "../logging/redact.js";
import { judge, productionDeps, type JudgeServiceDeps } from "./service.js";
import { JudgementError, withoutKey, type JudgementFailureKind } from "./types.js";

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

const PROBE_STATE = "Paris is the capital of France.";

const PROBE_QUESTIONS: JudgementQuestions = {
  probe: {
    type: "noul",
    instructions: "Is the statement true?",
    criteria: { true: "The statement is true.", false: "The statement is false." },
  },
};

const PROBE_DEADLINE_MS = 15_000;
const MAX_MESSAGE_CHARS = 300;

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

/** A message safe to show: the keys the judge resolved, URL queries and fragments, then the secret patterns. */
function safeMessage(message: string, keys: ReadonlySet<string>): string {
  let text = message;
  for (const key of keys) {
    text = withoutKey(text, key);
  }
  text = text.replace(/https?:\/\/[^\s"'<>)]+/gi, (url) => url.replace(/[?#].*$/, ""));
  text = redactSensitiveText(text, { mode: "tools" });
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS - 3)}...` : text;
}

export async function probeJudgementModel(
  params: { provider: string; model: string; cfg?: PlayerOneConfig; agentDir?: string },
  /** Seams a test replaces; production uses the judge's own. */
  base: JudgeServiceDeps = productionDeps(params),
): Promise<JudgementProbeResult> {
  const keys = new Set<string>();
  const deps: JudgeServiceDeps = {
    ...base,
    resolveApiKey: async (provider, profileId) => {
      const key = await base.resolveApiKey(provider, profileId);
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
    const result = await judge(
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
      message: safeMessage(raw, keys),
      latencyMs: deps.now() - started,
    };
  }
}
