import { loadConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isAcpSessionKey } from "../routing/session-key.js";
import { chatRowHasStarted } from "../sessions/chat-started.js";
import { requestNamesPicks } from "./server-methods/start-picks.js";
import type { GatewayRequestHandler, GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { loadSessionEntry, resolveSessionStoreKey } from "./session-utils.lookup.js";

/**
 * The order in which messages start a chat.
 *
 * A message sent into a new chat settles where the chat runs some time before the chat has a row that says so: models
 * are read, a harness starts, a recording is transcribed. Until then a second message would read the chat as new and
 * settle it again without the first one's picks. So each message sent into a chat that has not started holds a place
 * here until its picks are on the chat's row, and a queued one waits for the places taken before it. It waits for them
 * in a chat that has a session by then too: a harness start writes the session before the message's other picks.
 *
 * A place waits only for earlier ones, so two never wait for each other. A handler that hands its message on to the
 * queue gives its own place up first.
 */
/** `picks-lost`: refused, and it carried picks for the chat. Left out when the message says nothing about them. */
export type ChatStartOutcome = "accepted" | "picks-lost";

export type ChatStartPlace = {
  /**
   * Resolves once every place taken before this one has been given up. `picksLost`: the last of them to say was refused
   * with picks for the chat, so the chat this message waited for never got them.
   */
  earlierSettled: () => Promise<{ picksLost: boolean }>;
  /** Give the place up, saying how its message ended. Safe to call more than once: the first word counts. */
  release: (outcome?: ChatStartOutcome) => void;
};

type Settled = ChatStartOutcome | undefined;

const placesByChat = new Map<string, Set<Promise<Settled>>>();

/** Whether the chat has a session to run in, by its row. */
export function chatHasStarted(sessionKey: string, entry: SessionEntry | undefined): boolean {
  // A harness chat's key with no harness session on its row has not started, whatever else the row holds.
  return Boolean(entry?.acp) || (chatRowHasStarted(entry) && !isAcpSessionKey(sessionKey));
}

/** Whether a message is starting the chat now, so its picks may not be on the chat's row yet. */
export function isChatStarting(sessionKey: string): boolean {
  return placesByChat.has(resolveSessionStoreKey({ cfg: loadConfig(), sessionKey }));
}

/** Take a message's place in the chat's start. In a chat that has started it holds nothing for the messages after it. */
export function takeChatStartPlace(sessionKey: string): ChatStartPlace {
  const chat = resolveSessionStoreKey({ cfg: loadConfig(), sessionKey });
  const earlier = [...(placesByChat.get(chat) ?? [])];
  const earlierSettled = async () => {
    const outcomes = await Promise.all(earlier);
    return { picksLost: outcomes.findLast((outcome) => outcome !== undefined) === "picks-lost" };
  };
  if (chatHasStarted(sessionKey, loadSessionEntry(sessionKey).entry)) {
    return { earlierSettled, release: () => {} };
  }
  const places = placesByChat.get(chat) ?? new Set<Promise<Settled>>();
  placesByChat.set(chat, places);
  let settle: (outcome: Settled) => void = () => {};
  const place = new Promise<Settled>((resolve) => {
    settle = resolve;
  });
  places.add(place);
  return {
    earlierSettled,
    release: (outcome) => {
      places.delete(place);
      if (places.size === 0 && placesByChat.get(chat) === places) {
        placesByChat.delete(chat);
      }
      settle(outcome);
    },
  };
}

/** What a direct send's handler may do with its place; without either, the place ends as the handler returns. */
export type DirectSendPlace = {
  release: () => void;
  /** Hold the place past the handler's return, for a run that writes the chat's row itself, until `release`. */
  keep: () => void;
};

/** A handler that sends a message straight into a chat (`agent`, `chat.send`), holding the chat's start as it does. */
export function holdingChatStart(
  handler: (opts: GatewayRequestHandlerOptions, chatStart: DirectSendPlace) => Promise<void>,
): GatewayRequestHandler {
  return async (opts) => {
    const { sessionKey } = opts.params;
    const place = typeof sessionKey === "string" && sessionKey.trim() ? takeChatStartPlace(sessionKey) : undefined;
    let outcome: Settled;
    const release = () => place?.release(outcome);
    const respond: typeof opts.respond = (...answer) => {
      // Once accepted, the picks are the chat's, however the run ends.
      if (outcome !== "accepted") {
        outcome = answer[0] ? "accepted" : requestNamesPicks(opts.params) ? "picks-lost" : undefined;
      }
      opts.respond(...answer);
    };
    let kept = false;
    try {
      await handler(
        { ...opts, respond },
        {
          release,
          keep: () => {
            kept = true;
          },
        },
      );
    } catch (error) {
      kept = false;
      throw error;
    } finally {
      if (!kept) {
        release();
      }
    }
  };
}
