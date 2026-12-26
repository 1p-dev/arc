import { ARC_ROW_PROVIDER, replyFooterModel } from "@/lib/reply-model";

/** The part of a thread's message this reads. */
export interface AnswerMessage {
  id?: string;
  role?: string;
  metadata?: { custom?: Record<string, unknown> };
}

/** The newest reply that names its model, as the runtime wrote it on the reply. */
export interface HarnessAnswer {
  id: string;
  /** `provider/model`. */
  ref: string;
}

/**
 * The model that last answered in a harness chat: the one the runtime stamped on its newest reply, which is also what
 * the chat's `sessions.list` row names. The runtime stamps what the harness reports, and the model it was set to only
 * when the harness reports none. `agent.harness.models` can name a model that was only asked for before any reply.
 */
export function newestHarnessAnswer(messages: readonly AnswerMessage[]): HarnessAnswer | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const custom = message.metadata?.custom;
    // An attempt that failed answered nothing.
    if ((custom?.failedAttempt as { reason?: string } | undefined)?.reason === "error") continue;
    const provider = typeof custom?.provider === "string" ? custom.provider : "";
    // A row Arc wrote itself, such as the copy of a reply sent to a channel: no model answered it.
    if (provider === ARC_ROW_PROVIDER) continue;
    const model = replyFooterModel(provider, typeof custom?.model === "string" ? custom.model : undefined);
    if (provider && model) return { id: message.id ?? "", ref: `${provider}/${model}` };
  }
  return null;
}

/** Whether two refs name one model. Older chats have the same model under two provider names, so those don't count. */
export function sameModelRef(a: string, b: string): boolean {
  const id = (ref: string) => ref.slice(ref.lastIndexOf("/") + 1).toLowerCase();
  return id(a) === id(b);
}
