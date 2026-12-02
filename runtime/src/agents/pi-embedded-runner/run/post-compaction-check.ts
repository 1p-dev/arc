/**
 * Input-hold pre-turn loop for the after-compaction check hold
 * (`agents/pins/post-compaction-hold.ts`).
 *
 * Called at the top of `runEmbeddedPiAgent` inside the session's command lane
 * before the waiting message is persisted or sent to the model. Runs up to
 * `MAX_POST_COMPACTION_CHECK_TURNS` hidden tool-capable `post-compaction-check`
 * turns until `pins(action="confirm", confirmedPins=[...])` clears the hold;
 * after the cap, logs loudly, clears the hold, and lets the waiting message
 * proceed so no session can wedge.
 */
import type { PlayerOneConfig } from "../../../config/config.js";
import { isEngramAgentId } from "../../../engram/runtime-policy.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import type { InputSystemEntry } from "../../../sessions/system-entry.js";
import {
  clearPostCompactionHold,
  formatPostCompactionCheckPrompt,
  incrementPostCompactionCheckTurns,
  MAX_POST_COMPACTION_CHECK_TURNS,
  readActivePostCompactionHold,
} from "../../pins/post-compaction-hold.js";
import { PINS_TOOL_NAME } from "../../tools/pins-tool.js";

const log = createSubsystemLogger("agents/post-compaction-hold");

export type PostCompactionCheckAttemptInput = {
  inputSystemEntry: InputSystemEntry & { type: "post-compaction-check" };
  attempt: number;
};

export type PostCompactionCheckPreTurnsParams = {
  cfg?: PlayerOneConfig;
  sessionKey?: string;
  agentId: string;
  abortSignal?: AbortSignal;
  runCheckAttempt: (input: PostCompactionCheckAttemptInput) => Promise<{
    aborted: boolean;
    promptError?: unknown;
  }>;
};

export type PostCompactionCheckPreTurnsOutcome = {
  ranTurns: number;
  outcome: "not_held" | "confirmed" | "escaped_cap" | "aborted" | "error";
};

export async function runPostCompactionCheckPreTurns(
  params: PostCompactionCheckPreTurnsParams,
): Promise<PostCompactionCheckPreTurnsOutcome> {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || isEngramAgentId(params.agentId)) {
    return { ranTurns: 0, outcome: "not_held" };
  }
  let active = await readActivePostCompactionHold({ cfg: params.cfg, sessionKey });
  if (!active) {
    return { ranTurns: 0, outcome: "not_held" };
  }
  let ranTurns = 0;
  while (
    active &&
    ranTurns < MAX_POST_COMPACTION_CHECK_TURNS &&
    active.hold.checkTurns < MAX_POST_COMPACTION_CHECK_TURNS
  ) {
    if (params.abortSignal?.aborted) {
      return { ranTurns, outcome: "aborted" };
    }
    const attempt = Math.max(ranTurns, active.hold.checkTurns) + 1;
    const operationId = active.hold.operationId;
    const pinsToolLoaded = active.loadedTools.includes(PINS_TOOL_NAME);
    const text = formatPostCompactionCheckPrompt({
      pins: active.pins,
      attempt,
      maxAttempts: MAX_POST_COMPACTION_CHECK_TURNS,
      pinsToolLoaded,
    });
    await incrementPostCompactionCheckTurns({
      cfg: params.cfg,
      sessionKey,
      operationId,
    });
    const result = await params.runCheckAttempt({
      attempt,
      inputSystemEntry: {
        type: "post-compaction-check",
        text,
        idempotencyKey: `post-compaction-check:${operationId}:${attempt}`,
        data: {
          source: "compaction",
          event: "post_compaction_check",
          operationId,
          attempt,
        },
      },
    });
    ranTurns += 1;
    if (result.aborted || params.abortSignal?.aborted) {
      return { ranTurns, outcome: "aborted" };
    }
    if (result.promptError) {
      log.warn("post-compaction check turn failed; deferring to normal attempt", {
        evt: "post-compaction-check-failed",
        session: sessionKey,
        operationId,
        attempt,
        error:
          result.promptError instanceof Error
            ? result.promptError.message
            : typeof result.promptError === "string"
              ? result.promptError
              : "unknown error",
      });
      return { ranTurns, outcome: "error" };
    }
    active = await readActivePostCompactionHold({ cfg: params.cfg, sessionKey });
    if (!active) {
      return { ranTurns, outcome: "confirmed" };
    }
  }
  if (active) {
    log.warn("post-compaction check hold escaped after check turn cap; delivering waiting message", {
      evt: "post-compaction-hold-escaped",
      reason: "check_turn_cap",
      session: sessionKey,
      operationId: active.hold.operationId,
      unconfirmedPins: active.pins.map((pin) => pin.id),
      checkTurns: active.hold.checkTurns,
    });
    await clearPostCompactionHold({
      cfg: params.cfg,
      sessionKey,
      reason: "check_turn_cap",
    });
    return { ranTurns, outcome: "escaped_cap" };
  }
  return { ranTurns, outcome: "confirmed" };
}
