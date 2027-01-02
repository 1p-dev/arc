/**
 * What a start or a chat on a coding harness says when the only account that could serve it is used "only when picked"
 * (`only-when-picked.ts`). One wording for every stop: the start's two checks (`session-target-decision.ts`,
 * `harness-endpoint.ts`) and an open chat's requests (`translated.ts` and the two forwarding routes).
 */

import { harnessTakesNamedAccount } from "../../canon/harnesses/index.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";

/** Says what else switching Chat on does: a person may have switched it off on purpose. */
export const KEPT_FOR_PICK_FIX =
  "Switch Chat on for that account in its Used for panel (Admin, Accounts & Pools). Arc's own chats can then use it by themselves too.";

/** The answer to a request made with an API key. It names no account or pool: whoever holds the key reads it. */
export const KEPT_FOR_PICK_API_KEY = `The account that could serve this request is used only when picked, so nothing was sent. ${KEPT_FOR_PICK_FIX}`;

/** Added to a start's refusal. */
export const KEPT_FOR_PICK_START = `One that could is used only when picked, because Chat is off for it. ${KEPT_FOR_PICK_FIX}`;

/** The answer to an open chat's request. */
export function keptForPickAnswer(provider: string, harness: string | undefined): string {
  // Switching Chat on comes last: only that lets Arc's own chats use the account too.
  const fix = harnessTakesNamedAccount(harness)
    ? `Name it for this chat: /model <provider/model>@<account>. Or ${KEPT_FOR_PICK_FIX.charAt(0).toLowerCase()}${KEPT_FOR_PICK_FIX.slice(1)}`
    : KEPT_FOR_PICK_FIX;
  return `None of the accounts that pay for this chat can serve ${providerConsumerLabel(provider)} models automatically now. One could, but it's used only when picked. ${fix}`;
}
