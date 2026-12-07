import { runOutsideAnyTurn } from "../../agents/turn-use-scope.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runChatMeaningRoundOnce } from "../../search/chat-meaning/backfill.js";
import {
  type ChatMeaningAnswer,
  chatMeaningStatus,
  rebuildChatMeaning,
  setChatMeaning,
} from "../../search/chat-meaning/control.js";
import { type ChatMeaningDeps, productionChatMeaningDeps } from "../../search/chat-meaning/deps.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

/**
 * "Search chats by meaning", its own page under Admin > Memory (`/admin/chat-meaning`)
 * (private-repo/1p/plans/semantic-chat-search/sections/02-the-built-in-chat-provider.md#the-operators-switch):
 *
 * - `chatMeaning.status`: what the page shows, the back-fill's pace and last embedding included. Read scope, and
 *   read-only: the page reads it again every few seconds while the back-fill runs.
 * - `chatMeaning.set` `{ on }`: the switch. Switching on binds the vectors to the first routable embedding model
 *   that can serve and starts the back-fill at once. Admin scope: it bills the operator's embedding account.
 * - `chatMeaning.rebuild` `{ to }`: the confirmed move onto the first model, `to` being the key the card showed.
 *   Admin scope, for the same reason.
 *
 * A switch or a rebuild that cannot happen is an answer with the reason (`ok: false`), not a request error.
 */

const log = createSubsystemLogger("chat-meaning");

const MAX_MODEL_KEY_CHARS = 300;

/** Starts a back-fill round now, beside the scheduled ones, without holding the answer. */
function startRound(deps: ChatMeaningDeps): void {
  void runChatMeaningRoundOnce(deps).catch(() => {
    // The round has noted its failure for the card and logged it.
    log.debug("evt=chat_meaning_backfill_started_round_failed");
  });
}

async function answer(respond: RespondFn, work: () => Promise<ChatMeaningAnswer>, deps: ChatMeaningDeps) {
  try {
    // The operator's own index of the install's chats, for no turn (T-1207): its embedding account is judged as the
    // operator's, and the round it starts keeps no request's scope.
    const result = await runOutsideAnyTurn(work);
    if (result.ok && result.status.on) {
      runOutsideAnyTurn(() => startRound(deps));
    }
    respond(true, result, undefined);
  } catch (error) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
    );
  }
}

export function createChatMeaningHandlers(deps: ChatMeaningDeps = productionChatMeaningDeps): GatewayRequestHandlers {
  return {
    "chatMeaning.status": async ({ respond }) => {
      try {
        respond(true, { status: await runOutsideAnyTurn(() => chatMeaningStatus(deps)) }, undefined);
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
        );
      }
    },
    "chatMeaning.set": async ({ params, respond }) => {
      if (typeof params.on !== "boolean") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "chatMeaning.set needs on: true or false"));
        return;
      }
      const on = params.on;
      await answer(respond, () => setChatMeaning(on, deps), deps);
    },
    "chatMeaning.rebuild": async ({ params, respond }) => {
      const to = typeof params.to === "string" ? params.to.trim() : "";
      if (!to || to.length > MAX_MODEL_KEY_CHARS) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "chatMeaning.rebuild needs to: the model the card offered"),
        );
        return;
      }
      await answer(respond, () => rebuildChatMeaning(to, deps), deps);
    },
  };
}

export const chatMeaningHandlers: GatewayRequestHandlers = createChatMeaningHandlers();
