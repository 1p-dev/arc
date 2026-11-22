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

export function replyFooterModel(provider: string | undefined, model: string | undefined): string | undefined {
  if (!model) return undefined;
  return PLACEHOLDER_MODELS.has(`${provider ?? ""}/${model}`) ? undefined : model;
}
