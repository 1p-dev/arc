/**
 * One direct model completion, with no agent session behind it.
 *
 * Some work needs a sentence out of a model and nothing else a turn provides:
 * no tools, no skills, no transcript row, no websocket frame, no session to
 * reap afterwards. Telegram's topic labeller was the first
 * (`auto-reply/reply/auto-topic-label.ts`), the gateway's chat auto-titler is
 * the second, and they were about to be the same forty lines twice, which is
 * how the model resolution, the transport preparation and the key lookup drift
 * apart.
 *
 * Which model: the caller's `modelRef` when it gives one; else, for a job that
 * names its routing scope or need, the router's answer for that job
 * (`resolveModelForJob`: the topic labeller is a title, scope `auto-title`,
 * which asks for the cheap model); else the agent's own default
 * (`resolveDefaultModelForAgent`), so a caller with nothing to say needs
 * nothing set up. The effort is the route entry's own level (a pick by need
 * carries one), or the caller's `thinking`; with neither, the provider's own
 * default.
 */
import type { TextContent, ThinkingLevel as SimpleThinkingLevel } from "@earendil-works/pi-ai";
import type { RankedModelNeed } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logVerbose } from "../globals.js";
import { sleepWithAbort } from "../infra/backoff.js";
import {
  createDirectProviderAccountFailureReporter,
  isAbortLikeError,
  toDirectProviderError,
} from "./cooldown/provider-account-failure.js";
import { getApiKeyForModel, requireApiKeyUnlessAwsSdk } from "./model-auth.js";
import { BackgroundUseRefusedError } from "./model-picks.js";
import {
  type JobAccount,
  type ModelRef,
  resolveDefaultModelForAgent,
  resolveModelForJob,
  type ThinkLevel,
} from "./model-selection.js";
import { completeSimple } from "./pi-api-registry.js";
import { isConcurrencyLimitMessage } from "./pi-embedded-helpers/failover-matches.js";
import { resolveModelAsync } from "./pi-embedded-runner/model.js";
import { mapThinkingLevel } from "./pi-embedded-runner/utils.js";
import { providerOffFailure } from "./provider-off.js";
import { withStreamAuthProfileId } from "./providers/served-model-capture.js";
import type { ResolvedPoolRef } from "./routing/session-pool-rule.js";
import { prepareModelForSimpleCompletion } from "./simple-completion-transport.js";

export type SimpleCompletionParams = {
  /** The whole user message, prompt and content already joined by the caller. */
  message: string;
  cfg: PlayerOneConfig;
  /** Agent ID for model resolution. */
  agentId?: string;
  /** Routed agent directory for model/auth resolution. */
  agentDir?: string;
  /** The model to use. Absent, the router's model for the job (`routingScope`, `need`), else the agent's default. */
  modelRef?: ModelRef;
  /** The job's routing scope, so an operator rule and the need table can find it (e.g. `auto-title`). */
  routingScope?: string;
  /** What the job needs from its model, when it is not the chat itself. */
  need?: RankedModelNeed;
  /** The effort to run at; absent, the route entry's own level, else the provider's default. */
  thinking?: ThinkLevel;
  /**
   * The account a job by need runs on, and whether a person is using the chat
   * it serves (`jobAccount`): the pick stays on that account and its auth
   * profile. Absent: the account of the agent's own route.
   */
  account?: JobAccount["account"];
  attended?: boolean;
  /** The auth profile to run on, with `modelRef` (a caller that resolved its own chain). */
  profileId?: string;
  /** Optional hard payer-affinity allowlist, with `modelRef`. */
  allowedProfileIds?: readonly string[];
  /** Internal-only already-resolved pool for this turn/run; looked up directly without re-judging. */
  resolvedPool?: ResolvedPoolRef;
  /** Optional active Account Pool ID fencing route selection and credential resolution. */
  poolId?: string;
  /** Optional project ID for pool hierarchy resolution when `poolId` is not pinned explicitly. */
  projectId?: string;
  maxTokens: number;
  /** Left out, none is sent: some models refuse the whole request over it. */
  temperature?: number;
  timeoutMs: number;
  /**
   * Throw when the provider answers with an error instead of text. Some
   * providers resolve with `stopReason: "error"` and an empty body, which
   * otherwise reads as "the model said nothing" and hides the reason.
   */
  throwOnProviderError?: boolean;
  /** Prefix for the verbose log line, so a silent failure names its caller. */
  logLabel: string;
  /** Called with the provider's token counts, when the answer carries them. */
  onUsage?: (usage: { input: number; output: number }) => void;
};

/**
 * A level as a simple completion's options carry it: none for off or unset, as
 * btw sends it. pi-ai's formats read an absent level as their own off or
 * default. Ollama ignores this option: its level goes into the transport
 * (`prepareModelForSimpleCompletion`), where off sends `think: false`.
 */
function simpleReasoning(level: ThinkLevel | undefined): SimpleThinkingLevel | undefined {
  return level && level !== "off" ? (mapThinkingLevel(level) as SimpleThinkingLevel) : undefined;
}

function isTextContentBlock(block: { type: string }): block is TextContent {
  return block.type === "text";
}

/** How often a completion refused for too many requests at once is sent again, and the wait before each time. */
const BUSY_KEY_RETRIES = 2;
const BUSY_KEY_RETRY_DELAY_MS = 1_000;

type Completion = Awaited<ReturnType<typeof completeSimple>>;

/**
 * Send a completion, and send it again after a short wait while its key has as many requests open as it may: jobs
 * beside a turn share the turn's key, and the refusal clears once another request ends. Any other failure, the last
 * refusal, and a refusal with no time left before `deadlineAt` reach the caller as they came.
 */
async function sendWhenKeyIsFree(
  send: () => Promise<Completion>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<Completion> {
  for (let retry = 0; ; retry += 1) {
    const mayRetry = (refusal: string | undefined) =>
      retry < BUSY_KEY_RETRIES &&
      !signal.aborted &&
      Date.now() + BUSY_KEY_RETRY_DELAY_MS < deadlineAt &&
      isConcurrencyLimitMessage(refusal ?? "");
    try {
      const result = await send();
      if (result.stopReason !== "error" || !mayRetry(result.errorMessage)) {
        return result;
      }
    } catch (err) {
      if (!mayRetry(err instanceof Error ? err.message : String(err))) {
        throw err;
      }
    }
    await sleepWithAbort(BUSY_KEY_RETRY_DELAY_MS, signal);
  }
}

/**
 * Run the completion and return its text, or null when the model resolved to
 * nothing or answered with nothing. Auth and transport failures THROW: a caller
 * that must stay silent decides that for itself, and swallowing them here would
 * hide a misconfigured provider from every caller at once.
 */
export async function completeSimpleText(params: SimpleCompletionParams): Promise<string | null> {
  const { message, cfg, agentId, agentDir, maxTokens, temperature, timeoutMs, logLabel } = params;
  const job:
    | {
        ref?: ModelRef;
        thinking?: ThinkLevel;
        profileId?: string;
        allowedProfileIds?: readonly string[];
        refused?: string;
      }
    | undefined = params.modelRef
    ? {
        ref: params.modelRef,
        ...(params.profileId ? { profileId: params.profileId } : {}),
        ...(params.allowedProfileIds ? { allowedProfileIds: params.allowedProfileIds } : {}),
      }
    : params.routingScope || params.need
      ? resolveModelForJob({
          cfg,
          agentId,
          scope: params.routingScope,
          need: params.need,
          ...(params.account ? { account: params.account } : {}),
          ...(params.attended !== undefined ? { attended: params.attended } : {}),
          ...(params.resolvedPool ? { resolvedPool: params.resolvedPool } : {}),
          ...(params.poolId ? { poolId: params.poolId } : {}),
          ...(params.projectId ? { projectId: params.projectId } : {}),
        })
      : (() => {
          const ref = resolveDefaultModelForAgent({ cfg, agentId });
          return ref ? { ref } : undefined;
        })();
  if (job?.refused) {
    // A job no person watches, on an account whose terms rule out background
    // use: it must not run, and it never moves to another account.
    throw new BackgroundUseRefusedError(job.refused);
  }
  const modelRef = job?.ref;
  const thinking = params.thinking ?? job?.thinking;
  if (!modelRef) {
    // No model to complete with: nothing routed, no provider connected.
    logVerbose(`${logLabel}: no model to complete with (no provider connected)`);
    return null;
  }
  const providerOff = providerOffFailure(modelRef);
  if (providerOff) {
    throw providerOff;
  }
  const resolved = await resolveModelAsync(modelRef.provider, modelRef.model, agentDir, cfg, {
    waitForProviderList: {},
  });
  if (!resolved.model) {
    logVerbose(`${logLabel}: failed to resolve model ${modelRef.provider}/${modelRef.model}`);
    return null;
  }
  const completionModel = prepareModelForSimpleCompletion({
    model: resolved.model,
    cfg,
    ...(thinking ? { thinking } : {}),
  });

  const resolvedAuth = await getApiKeyForModel({
    model: completionModel,
    cfg,
    agentDir,
    ...(params.poolId ? { poolId: params.poolId } : {}),
    // The job's chat's own credential, when its account pins one (or hard payer-affinity allowlist).
    ...(job?.allowedProfileIds ? { allowedProfiles: job.allowedProfileIds } : {}),
    ...(job?.profileId && (!job?.allowedProfileIds || job.allowedProfileIds.length <= 1)
      ? { profileId: job.profileId }
      : job?.profileId && job?.allowedProfileIds?.includes(job.profileId)
        ? { preferredProfile: job.profileId }
        : {}),
    // A background call on the chat's model chooses its account by itself.
    routableFor: "chat",
  });
  // Amazon Bedrock on the host's own AWS credentials sends no key: pi-ai signs the request.
  const apiKey = requireApiKeyUnlessAwsSdk(resolvedAuth, modelRef.provider); // secret-scan-ok: resolved credential
  const accountFailureReporter = createDirectProviderAccountFailureReporter({
    provider: completionModel.provider,
    profileId: resolvedAuth.profileId,
    modelId: completionModel.id,
    cfg,
    agentDir,
  });

  const controller = new AbortController();
  const deadlineAt = Date.now() + timeoutMs;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const send = () =>
    completeSimple(
      completionModel,
      {
        messages: [
          {
            role: "user",
            content: message,
            timestamp: Date.now(),
          },
        ],
      },
      withStreamAuthProfileId(
        {
          apiKey,
          maxTokens,
          ...(temperature !== undefined ? { temperature } : {}),
          ...(simpleReasoning(thinking) ? { reasoning: simpleReasoning(thinking) } : {}),
          signal: controller.signal,
        },
        resolvedAuth.profileId,
      ),
    );
  let result: Completion;
  try {
    result = await sendWhenKeyIsFree(send, controller.signal, deadlineAt);
  } catch (err) {
    if (!controller.signal.aborted && !isAbortLikeError(err)) {
      await accountFailureReporter?.report(err);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }

  if (params.onUsage && result.usage) {
    params.onUsage({ input: result.usage.input, output: result.usage.output });
  }

  if (result.stopReason === "error" && !controller.signal.aborted) {
    await accountFailureReporter?.report(toDirectProviderError(result, "the provider answered with error and no text"));
  }

  if (params.throwOnProviderError && (result.stopReason === "error" || result.stopReason === "aborted")) {
    throw new Error(result.errorMessage || `the provider answered with ${result.stopReason} and no text`);
  }

  const text = result.content
    .filter(isTextContentBlock)
    .map((b) => b.text)
    .join("")
    .trim();

  return text || null;
}
