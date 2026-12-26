/**
 * The sentence that says a change ended the account the operator had named for a harness chat
 * (`/model <provider/model>@<account>`), so who pays does not change without a word. One wording for a typed `/model`,
 * the `/acp` commands and `sessions.patch` (the composer's picker, an agent's `models` switch).
 */

import { harnessTakesNamedAccount } from "../canon/harnesses/index.js";
import { providerAccountSubject } from "../canon/provider-account-subject.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { pickedSessionAccountOf } from "./session-account.js";

/** Undefined when the chat had no named account, or still has one. It names the provider, never an id or email. */
export function pickedAccountEnd(
  before: SessionEntry | undefined,
  after: SessionEntry | undefined,
): string | undefined {
  const picked = harnessTakesNamedAccount(before?.acp?.agent) ? pickedSessionAccountOf(before) : undefined;
  if (!picked || pickedSessionAccountOf(after)) {
    return undefined;
  }
  return `The account named for this chat (${providerAccountSubject(picked)}) no longer applies: its pool's accounts pay now. To name it again, send /model <provider/model>@<account> in the chat.`;
}
