import { REFUSAL_STAYS_SENTENCE } from "../../canon/displacement.js";
import { appendModelFitRefusalSystemEntry } from "../../gateway/system-entry.js";
import type { ModelPickRefusal } from "../../sessions/model-pick-refusal.js";
import { type AccountChat, shouldHideAccount } from "../account-visibility.js";
import type { ReplyPayload } from "../types.js";
import type { HandleDirectiveOnlyParams } from "./directive-handling.params.js";

/**
 * What a `/model` the chat can't take is answered with. The refusal is kept in the chat, where the web chat draws it as
 * a card; every other surface gets `text` as the reply. Nothing of the chat changes: neither its model nor its account.
 */
export async function answerRefusedPick(params: {
  refusal: Parameters<typeof appendModelFitRefusalSystemEntry>[0]["refusal"];
  text: string;
  chat: Pick<
    HandleDirectiveOnlyParams,
    "sessionKey" | "sessionEntry" | "storePath" | "surface" | "modelRefusalRequestId"
  >;
  agentId: string;
}): Promise<ReplyPayload | undefined> {
  const { refusal, chat } = params;
  const appended = await appendModelFitRefusalSystemEntry({
    sessionKey: chat.sessionKey,
    refusal,
    ...(chat.modelRefusalRequestId
      ? { idempotencyKey: `${chat.modelRefusalRequestId}:model-refused:${refusal.candidate}` }
      : {}),
    sessionEntry: chat.sessionEntry,
    ...(chat.storePath ? { storePath: chat.storePath } : {}),
    agentId: params.agentId,
  });
  if (!appended.ok) {
    throw new Error(`Failed to persist model refusal: ${appended.error}`);
  }
  return chat.surface === "webchat" ? undefined : { text: params.text };
}

/**
 * A `/model` refused because the operator ignored the model or switched its provider off. What the operator switched is
 * theirs to know: the owner, in a chat of their own, reads the reason and a way back that works in any channel. Anyone
 * else, or a group, reads only that it can't be used, and so does the chat's agent, which could repeat it there.
 */
export function refusedPinAnswer(
  refusal: ModelPickRefusal,
  chat: AccountChat | undefined,
): { refusal: ModelPickRefusal; text: string } {
  if (refusal.kind === "MODEL_DISABLED") {
    return { refusal, text: `${refusal.message} ${REFUSAL_STAYS_SENTENCE}` };
  }
  if (!chat || shouldHideAccount(chat)) {
    const message = `Can't switch to \`${refusal.candidate}\`: it can't be used in this chat. Pick another model.`;
    return {
      refusal: { ...refusal, message, operatorMessage: refusal.message },
      text: `${message} ${REFUSAL_STAYS_SENTENCE}`,
    };
  }
  const reason =
    refusal.kind === "MODEL_IGNORED"
      ? `Can't switch to \`${refusal.candidate}\`: you're ignoring it. To use it, ask your main assistant to stop ignoring it.`
      : refusal.message;
  return { refusal, text: `${reason} ${REFUSAL_STAYS_SENTENCE}` };
}
