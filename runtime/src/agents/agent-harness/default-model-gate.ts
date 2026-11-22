import { gateHarnessPin, type HarnessPinGate } from "../harness-chat-model/pin-gate.js";
import type { HarnessCreator } from "../harness-permissions/index.js";
import type { HarnessCreationRefusal } from "./creation.js";

/**
 * An agent's choice of a harness agent's default model meets the operator's rules on models kept out of automatic
 * use (`harness-chat-model/pin-gate.ts`), at the agent's making and on a change of it (`update.ts`), as a model it
 * names for a chat or a start does: a session started with no model named runs on the default, so a default an agent
 * set would otherwise carry a model past the rules (security review of lane I, M-1). The operator's one yes, if one is
 * needed, is spent here, just before the row is written; the operator's own choice is not gated.
 */
export function harnessDefaultModelPinRefusal(
  editor: HarnessCreator,
  model: string | null,
  before: string | null,
  gate: HarnessPinGate | undefined,
  done: "created" | "changed",
): HarnessCreationRefusal | undefined {
  if (editor.kind !== "agent" || model === null || model === before) {
    return undefined;
  }
  const refusal = gateHarnessPin(model, gate);
  return refusal
    ? { ok: false, error: "model_not_routable", message: `${refusal.message} Nothing was ${done}.` }
    : undefined;
}
