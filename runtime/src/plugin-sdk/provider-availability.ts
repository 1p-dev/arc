// The provider arm of operator intent, for plugin-side surfaces (#488).
//
// "Which providers has the operator switched off" has ONE derivation (canon):
// only an explicit providers-store `enabled: false` row is intent, and the set
// is alias-normalised so a spelling (kimi-code -> kimi) cannot defeat the
// switch. The plugin's onboard.status projection consumes it from here so the
// normalisation happens once, gateway-side, and the UI reads a finished
// boolean instead of re-deriving it with a lowercase compare.
export {
  isProviderSwitchedOff,
  resolveOperatorDisabledProviderIds,
} from "../canon/availability.js";
export { normalizeProviderIdForAuth } from "../agents/model-selection.js";
