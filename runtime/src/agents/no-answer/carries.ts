/** Whether a model can take over a turn: its images and its tools. What the catalogue doesn't say counts as yes. */

import { capabilitiesDeclareNoToolUse } from "../../catalog/curated-models.js";
import { getPrimedCapabilities, getPrimedInputModalities } from "../routing/router.js";

export function modelCarriesTurn(
  ref: { provider: string; model: string },
  turn: { requiresImageInput: boolean; requiresTools: boolean },
): boolean {
  const inputs = getPrimedInputModalities(ref.provider, ref.model) ?? [];
  if (turn.requiresImageInput && inputs.length > 0 && !inputs.includes("image")) {
    return false;
  }
  return !turn.requiresTools || !capabilitiesDeclareNoToolUse(getPrimedCapabilities(ref.provider, ref.model));
}
