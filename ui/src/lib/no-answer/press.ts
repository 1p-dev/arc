/**
 * The press on the card of a turn that no account could answer. The page names the card and the choice only: the
 * runtime takes the model and the account from the card it stored, checks them again and sends the message once,
 * whichever window asks. Here, one press at a time for a card, also when the card is drawn anew in between.
 */

import type { GatewayClient } from "@/gateway/client";
import { parsePressed } from "./parse";
import type { NoAnswerChoice, NoAnswerPressed } from "./types";

export const ANSWER_FAILED_METHOD = "chat.answerFailed";

const NOT_SENT = "Arc didn't confirm this. Try again.";

/** `pressed`: what the runtime says was done, which is the first press's when a second one asked for something else. */
export type PressResult = {
  pressed?: NoAnswerPressed;
  message?: string;
  /** The run of the press that stood on the card before this one. Once another stands there, that one is newer. */
  over?: string;
};

const underway = new Map<string, Promise<PressResult>>();

const keyOf = (sessionKey: string, entryId: string) => `${sessionKey}\u0000${entryId}`;

/** The press this card is waiting for, when the card is drawn anew during it. */
export function pressUnderway(
  sessionKey: string | null,
  entryId: string | undefined,
): Promise<PressResult> | undefined {
  return sessionKey && entryId ? underway.get(keyOf(sessionKey, entryId)) : undefined;
}

export function answerFailedMessage(
  gateway: Pick<GatewayClient, "request">,
  press: { sessionKey: string; entryId: string; choice: NoAnswerChoice },
  over?: string,
): Promise<PressResult> {
  const key = keyOf(press.sessionKey, press.entryId);
  const running = underway.get(key);
  if (running) return running;
  const asked = gateway
    .request(ANSWER_FAILED_METHOD, press)
    .then(
      (res): PressResult =>
        res.ok
          ? { pressed: parsePressed((res.payload as { pressed?: unknown } | undefined)?.pressed) ?? { choice: press.choice } }
          : { message: res.error?.message?.trim() || NOT_SENT },
      (): PressResult => ({ message: NOT_SENT }),
    )
    .then((result): PressResult => ({ ...result, over }))
    .finally(() => underway.delete(key));
  underway.set(key, asked);
  return asked;
}
