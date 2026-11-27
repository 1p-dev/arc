/**
 * Which code runs in the operator's own browser is the operator's, never an agent's choice.
 *
 * Two config keys decide it: `gateway.controlUi.root`, the dashboard bundle the gateway serves, and
 * `gateway.controlUi.assetOrigin`, the origin its scripts load from (control-ui-asset-origin.ts). The page they
 * load holds the device's signing key, so a value an agent chose would run the agent's code with that key. An agent
 * reaches the config through `site_admin` and the config RPCs; a write from either that sets, changes or removes
 * either key is refused under every mode, with no confirm that could allow it. The operator's own write is not
 * refused, and `PLAYER_ONE_UI_ASSET_ORIGIN` is the host's, outside both writers. By value and pure, so both writers
 * ask the same question (as `signed-requests/agent-write-guard.ts` does for its section).
 */

import { isDeepStrictEqual } from "node:util";
import { ownField } from "../signed-requests/mcp-auth.js";

/** The `gateway.controlUi` keys only the operator may change. */
export const OPERATOR_ONLY_CONTROL_UI_KEYS = ["root", "assetOrigin"] as const;

/** The config paths an agent's write would change that only the operator may change. Empty when there are none. */
export function changedOperatorOnlyControlUiPaths(before: unknown, after: unknown): string[] {
  const controlUi = (config: unknown) => ownField(ownField(config, "gateway"), "controlUi");
  return OPERATOR_ONLY_CONTROL_UI_KEYS.filter(
    (key) => !isDeepStrictEqual(ownField(controlUi(before), key) ?? null, ownField(controlUi(after), key) ?? null),
  ).map((key) => `gateway.controlUi.${key}`);
}

export const CONTROL_UI_AGENT_WRITE_REFUSAL =
  "the dashboard bundle (gateway.controlUi.root) and the origin its scripts load from (gateway.controlUi.assetOrigin) decide which code runs in the operator's own browser, so they are the operator's to change (the config file, or PLAYER_ONE_UI_ASSET_ORIGIN on the host); an agent cannot set, change or remove them";
