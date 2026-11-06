/**
 * Where a public link and a chat invite are managed from, since they became
 * shares of kinds `agent` and `chat` (private-repo/1p/plans/shared-documents/ D29): not the
 * pairing tool and not an `a2a.open.*` or `a2a.chat.*` method, but `shares.*`
 * and the `share` tool, whose own gate keeps widening for a person's
 * connection or an approved card.
 *
 * Asserted against the unions and the method map, never a handler's behaviour:
 * an action that does not exist cannot be called by a model that has been
 * argued into trying.
 */

import { describe, expect, it } from "vitest";
import { createA2aConnectionsTool } from "../../agents/tools/a2a-connections.js";
import { SHARE_RPC_REFUSALS } from "../../sharing/types.js";
import { A2A_HUMAN_ONLY_RPC_METHODS, A2A_MANAGEMENT_TOOL_ACTIONS, A2A_RPC_METHODS } from "../contract.js";

const FOLDED_ACTIONS = [
  "open",
  "open_update",
  "open_suspend",
  "open_resume",
  "open_rotate",
  "open_close",
  "invite",
  "join",
];

describe("the public link and the chat invite after the fold", () => {
  it("is not an action of the pairing tool, nor of the schema a model is shown", () => {
    const actions: readonly string[] = A2A_MANAGEMENT_TOOL_ACTIONS;
    const shown: readonly string[] = createA2aConnectionsTool().parameters.properties.action.enum;
    for (const action of FOLDED_ACTIONS) {
      expect(actions, action).not.toContain(action);
      expect(shown, action).not.toContain(action);
    }
  });

  it("names the share tool when a model calls a folded action", async () => {
    for (const action of ["open", "invite", "join"]) {
      const answer = await createA2aConnectionsTool().execute("call-1", { action: action as never });
      const said = JSON.stringify(answer);
      expect(said, action).toContain("Unknown action");
      expect(said, action).toContain("`share` tool");
    }
  });

  it("names no argument the folded actions took", () => {
    const names = Object.keys(createA2aConnectionsTool().parameters.properties);
    for (const gone of ["expiresInDays", "maxUses", "link", "terms"]) {
      expect(names, gone).not.toContain(gone);
    }
  });

  it("has no a2a.open or a2a.chat method left, and never had a confirm click on the A2A list", () => {
    const methods: readonly string[] = Object.values(A2A_RPC_METHODS);
    expect(methods.filter((method) => method.startsWith("a2a.open."))).toEqual([]);
    expect(methods.filter((method) => method.startsWith("a2a.chat."))).toEqual([]);
    expect([...A2A_HUMAN_ONLY_RPC_METHODS]).toEqual([A2A_RPC_METHODS.pairApprove]);
  });

  it("refuses through the share envelope with today's token for every way opening, inviting or joining can be refused", () => {
    for (const reason of [
      "unknown_publication",
      "not_local",
      "not_sandboxed",
      "already_open",
      "not_open",
      "invalid_settings",
      "no_origin",
      "identity_unavailable",
      "not_hosted_chat",
      "invalid_invite",
      "bad_join_link",
      "join_no_grant",
      "join_unconfirmed",
      "already_in_conversation",
      "join_invalid",
      "join_revoked",
      "join_expired",
      "join_used_up",
      "join_chat_gone",
    ]) {
      expect(SHARE_RPC_REFUSALS, reason).toContain(reason);
    }
  });
});
