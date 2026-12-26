/** The provider the runtime stamps on assistant rows it writes itself, where no model answered. */
export const ARC_ROW_PROVIDER = "player-one";

/**
 * The model a reply's footer names. A row the runtime wrote without a model
 * carries a placeholder in the model's place: a coding harness's reply whose
 * model was not known (`acp-runtime`, runtime
 * `commands/acp-turn-transcript.ts` `ACP_TURN_ASSISTANT_SHAPE`) and a line the
 * gateway injected (`gateway-injected`). Neither is a model, so the footer
 * names none rather than "acp runtime". The runtime's
 * `acp-turn-transcript.ui-parity.test.ts` keeps these in step with it.
 */
const PLACEHOLDER_MODELS = new Set(["player-one/acp-runtime", "player-one/gateway-injected"]);

/**
 * A model id's characters, its variant brackets, at most 128 long, as the runtime reads a harness's model name
 * (`agents/harness-chat-model/model-ref.ts`). A row naming anything else (a long string, a newline, markup a harness
 * reported) shows no model: the footer is plain text, and never a harness's own words.
 */
const MODEL_NAME = /^[A-Za-z0-9._:@[\]/-]{1,128}$/;

export function replyFooterModel(provider: string | undefined, model: string | undefined): string | undefined {
  if (!model || !MODEL_NAME.test(model)) return undefined;
  return PLACEHOLDER_MODELS.has(`${provider ?? ""}/${model}`) ? undefined : model;
}
