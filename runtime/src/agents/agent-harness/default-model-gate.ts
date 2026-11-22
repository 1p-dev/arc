import { harnessPinRefusal, type HarnessPinGate, spendHarnessPin } from "../harness-chat-model/pin-gate.js";
import type { HarnessCreationRefusal, HarnessCreator } from "./creation.js";
import type { AgentHarnessRow, HarnessModelSetter } from "./store.js";

/**
 * An agent's choice of a harness agent's default model meets the operator's rules on models kept out of automatic
 * use (`harness-chat-model/pin-gate.ts`), at the agent's making and on a change of it (`update.ts`), as a model it
 * names for a chat or a start does: a session started with no model named runs on the default, so a default an agent
 * set would otherwise carry a model past the rules (security review of lane I, M-1). The operator's own choice is not
 * gated: it stands as his yes for starts of the agent on it (`modelSetBy`, ruling of 22 Nov 2026).
 *
 * Two halves, so that a change that is refused for any other reason never spends the yes: `refusal` asks before
 * anything is checked further, and `spend` uses the yes after the last check that can refuse, just before the row is
 * written.
 */
type DefaultModelChoice = {
  editor: HarnessCreator;
  model: string | null;
  before: string | null;
  gate: HarnessPinGate | undefined;
  done: "created" | "changed";
};

function gated(choice: DefaultModelChoice): string | undefined {
  return choice.editor.kind === "agent" && choice.model !== null && choice.model !== choice.before
    ? choice.model
    : undefined;
}

function refused(choice: DefaultModelChoice, message: string): HarnessCreationRefusal {
  return { ok: false, error: "model_not_routable", message: `${message} Nothing was ${choice.done}.` };
}

/** Why an agent may not set this default, asked before anything is written; undefined when it may. */
export function harnessDefaultModelPinRefusal(choice: DefaultModelChoice): HarnessCreationRefusal | undefined {
  const model = gated(choice);
  const refusal = model ? harnessPinRefusal(model, choice.gate) : undefined;
  return refusal ? refused(choice, refusal.message) : undefined;
}

/** The operator's one yes for it, spent after the last refusal; the refusal when a grant was spent in between. */
export function spendHarnessDefaultModelPin(choice: DefaultModelChoice): HarnessCreationRefusal | undefined {
  const model = gated(choice);
  const refusal = model ? spendHarnessPin(model, choice.gate) : undefined;
  return refusal ? refused(choice, refusal.message) : undefined;
}

/**
 * Who set a row's default model, written by the runtime from who made the change and never from what it named: a new
 * default is its editor's; one kept is whoever set it; none has none.
 */
export function harnessModelSetBy(
  editor: HarnessCreator,
  model: string | null,
  before: Pick<AgentHarnessRow, "model" | "modelSetBy"> | undefined,
): HarnessModelSetter | null {
  if (model === null) {
    return null;
  }
  return before && before.model === model ? before.modelSetBy : editor.kind;
}
