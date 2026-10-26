/**
 * Where a public link is managed from, since it became a share of kind `agent`
 * (planning/shared-documents D29): not the pairing tool and not an `a2a.open.*`
 * method, but `shares.*` and the `share` tool, whose own gate keeps widening for
 * a person's connection or an approved card.
 *
 * Asserted against the unions and the method map, never a handler's behaviour:
 * an action that does not exist cannot be called by a model that has been
 * argued into trying.
 */

import { describe, expect, it } from "vitest";
import { createA2aConnectionsTool } from "../../agents/tools/a2a-connections.js";
import { SHARE_RPC_REFUSALS } from "../../sharing/types.js";
import { A2A_HUMAN_ONLY_RPC_METHODS, A2A_MANAGEMENT_TOOL_ACTIONS, A2A_RPC_METHODS } from "../contract.js";

const FOLDED_ACTIONS = ["open", "open_update", "open_suspend", "open_resume", "open_rotate", "open_close"];

describe("the public link after the fold", () => {
  it("is not an action of the pairing tool, nor of the schema a model is shown", () => {
    const actions: readonly string[] = A2A_MANAGEMENT_TOOL_ACTIONS;
    const shown: readonly string[] = createA2aConnectionsTool().parameters.properties.action.enum;
    for (const action of FOLDED_ACTIONS) {
      expect(actions, action).not.toContain(action);
      expect(shown, action).not.toContain(action);
    }
  });

  it("names the share tool when a model calls a folded action", async () => {
    const answer = await createA2aConnectionsTool().execute("call-1", { action: "open" as never });
    const said = JSON.stringify(answer);
    expect(said).toContain("Unknown action");
    expect(said).toContain("`share` tool");
  });

  it("has no a2a.open method left, and never had a confirm click on the A2A list", () => {
    const methods: readonly string[] = Object.values(A2A_RPC_METHODS);
    expect(methods.filter((method) => method.startsWith("a2a.open."))).toEqual([]);
    expect([...A2A_HUMAN_ONLY_RPC_METHODS]).toEqual([A2A_RPC_METHODS.pairApprove]);
  });

  it("refuses through the share envelope with today's token for every way opening can be refused", () => {
    for (const reason of [
      "unknown_publication",
      "not_local",
      "not_sandboxed",
      "already_open",
      "not_open",
      "invalid_settings",
      "no_origin",
      "identity_unavailable",
    ]) {
      expect(SHARE_RPC_REFUSALS, reason).toContain(reason);
    }
  });
});
