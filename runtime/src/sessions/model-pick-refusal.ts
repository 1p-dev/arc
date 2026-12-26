import { type ModelPinRefusal, resolveModelPinRefusal } from "../agents/model-selection.js";
import { isCuratedChatUnsupported } from "../catalog/curated-models.js";

/** A model that can't drive a chat (an image or translate model). Nothing in it is private: everyone reads the same. */
export type ModelCannotChatRefusal = { kind: "MODEL_DISABLED"; candidate: string; message: string };

export type ModelPickRefusal = ModelPinRefusal | ModelCannotChatRefusal;

/**
 * Why a `/model` may not be saved as the chat's pick, whoever reads the command: the chat's directives
 * (`auto-reply/reply/directive-handling.model-selection.ts`) and the `agent` call (`commands/agent.ts`), which the web
 * chat uses for a `/model` inside a message. The operator ignored the model or switched its provider off, or the model
 * can't run a chat. The account pool and the context window are asked after this.
 */
export function resolveModelPickRefusal(pick: { provider: string; model: string }): ModelPickRefusal | undefined {
  const pinned = resolveModelPinRefusal(pick);
  if (pinned) {
    return pinned;
  }
  if (!isCuratedChatUnsupported(pick.provider, pick.model)) {
    return undefined;
  }
  const candidate = `${pick.provider}/${pick.model}`;
  return {
    kind: "MODEL_DISABLED",
    candidate,
    message: `${candidate} is a specialist (image/translate) model and can't run chats or agents. Pick a chat model: /models or /model <provider/model>.`,
  };
}
