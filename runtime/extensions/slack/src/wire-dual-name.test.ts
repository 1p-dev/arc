import { describe, expect, it } from "vitest";
import {
  LEGACY_SLACK_REPLY_BUTTON_ACTION_ID,
  LEGACY_SLACK_REPLY_SELECT_ACTION_ID,
  SLACK_REPLY_BUTTON_ACTION_ID,
  SLACK_REPLY_SELECT_ACTION_ID,
  buildSlackInteractiveBlocks,
  isSlackReplyActionId,
} from "./blocks-render.js";
import {
  LEGACY_SLACK_EXTERNAL_ARG_MENU_PREFIX,
  SLACK_EXTERNAL_ARG_MENU_PREFIX,
  createSlackExternalArgMenuStore,
} from "./monitor/external-arg-menu-store.js";

/**
 * R2 lane C: Slack's interactive ids are dual-named.
 *
 * These are the sharpest wire values in the extension set, because Slack keeps
 * them. An `action_id` and a `block_id` are written into a message that sits in
 * a channel indefinitely; the click that sends them back can arrive a year
 * after the message was posted, from a build that no longer exists. So the old
 * spellings are accepted forever and only the emitted ones move.
 *
 * The reply ids are matched by `isSlackReplyActionId` rather than by two
 * equality checks at the call site, so there is one place that knows which
 * spellings exist. The external-arg-menu block id carries a lookup TOKEN after
 * its prefix, and the store's reader takes either prefix and the same token.
 *
 * The `player_one_reply_buttons_N` / `player_one_reply_select_N` block ids are the
 * one case with no reader to widen: the confirmation rewrite matches the
 * inbound `block_id` against the blocks of the SAME inbound message, so both
 * sides always come off one wire payload and a message posted under the old
 * prefix keeps working untouched. Pinned below so that stays true.
 */
describe("slack reply action ids", () => {
  it("emits the Player One spelling and accepts the Player One one", () => {
    expect(SLACK_REPLY_BUTTON_ACTION_ID).toBe("easy:reply_button");
    expect(SLACK_REPLY_SELECT_ACTION_ID).toBe("easy:reply_select");
    expect(LEGACY_SLACK_REPLY_BUTTON_ACTION_ID).toBe("openclaw:reply_button");
    expect(LEGACY_SLACK_REPLY_SELECT_ACTION_ID).toBe("openclaw:reply_select");
  });

  it("recognises a click on a message posted under either spelling", () => {
    for (const id of ["easy:reply_button", "easy:reply_select", "openclaw:reply_button", "openclaw:reply_select"]) {
      expect(isSlackReplyActionId(id), id).toBe(true);
    }
    // Controls: a plugin's own action id is not a reply id, and neither is a
    // near miss on the prefix.
    expect(isSlackReplyActionId("player_one_cmdarg")).toBe(false);
    expect(isSlackReplyActionId("easy:reply_buttons")).toBe(false);
    expect(isSlackReplyActionId("")).toBe(false);
  });

  // mai, 2026-10-02: Slack refused an operator question's A/B/C and an exec
  // approval's Once/Always/No as invalid_blocks ("action_id already exists"):
  // every button in a row shared one action id.
  it("gives every button in a row its own action id, and still recognises it", () => {
    const [row] = buildSlackInteractiveBlocks({
      blocks: [
        {
          type: "buttons",
          buttons: [
            { label: "Once", value: "exa:allow-once:a1" },
            { label: "Always", value: "exa:allow-always:a1" },
            { label: "No", value: "exa:deny:a1" },
          ],
        },
      ],
    }) as Array<{ elements?: Array<{ action_id?: string }> }>;
    const ids = (row?.elements ?? []).map((element) => element.action_id ?? "");

    expect(new Set(ids).size).toBe(3);
    for (const id of ids) {
      expect(isSlackReplyActionId(id), id).toBe(true);
    }
    expect(isSlackReplyActionId("openclaw:reply_button:2")).toBe(true);
    expect(isSlackReplyActionId("easy:reply_button:x")).toBe(false);
    expect(isSlackReplyActionId("codex:1")).toBe(false);
  });

  it("renders new messages under the Player One action ids and block ids", () => {
    const blocks = buildSlackInteractiveBlocks({
      blocks: [
        { type: "buttons", buttons: [{ label: "Yes", value: "yes" }] },
        { type: "select", options: [{ label: "One", value: "1" }] },
      ],
    }) as Array<{ block_id?: string; elements?: Array<{ action_id?: string }> }>;
    const buttonBlock = blocks.find((b) => b.block_id?.startsWith("player_one_reply_buttons_"));
    const selectBlock = blocks.find((b) => b.block_id?.startsWith("player_one_reply_select_"));
    expect(buttonBlock?.block_id).toBe("player_one_reply_buttons_1");
    expect(selectBlock?.block_id).toBe("player_one_reply_select_1");
    expect(buttonBlock?.elements?.[0]?.action_id).toBe("easy:reply_button:0");
    expect(selectBlock?.elements?.[0]?.action_id).toBe("easy:reply_select");
    // Control: nothing renders the old prefix any more.
    expect(blocks.some((b) => b.block_id?.startsWith("player_one_"))).toBe(false);
  });
});

describe("slack external arg menu block id", () => {
  it("emits the Player One prefix and accepts the Player One one", () => {
    expect(SLACK_EXTERNAL_ARG_MENU_PREFIX).toBe("player_one_cmdarg_ext:");
    expect(LEGACY_SLACK_EXTERNAL_ARG_MENU_PREFIX).toBe("player_one_cmdarg_ext:");
  });

  it("reads the same token back under either prefix", () => {
    const store = createSlackExternalArgMenuStore();
    const token = store.create({ choices: [{ label: "a", value: "a" }], userId: "U1" });
    expect(store.readToken(`${SLACK_EXTERNAL_ARG_MENU_PREFIX}${token}`)).toBe(token);
    expect(store.readToken(`${LEGACY_SLACK_EXTERNAL_ARG_MENU_PREFIX}${token}`)).toBe(token);
    expect(store.get(token)?.userId).toBe("U1");
    // Controls: an unprefixed block id and a malformed token are still refused,
    // which is what stops the menu becoming a lookup oracle.
    expect(store.readToken(token)).toBeUndefined();
    expect(store.readToken(`${SLACK_EXTERNAL_ARG_MENU_PREFIX}short`)).toBeUndefined();
    expect(store.readToken(`player_one_cmdarg_extra:${token}`)).toBeUndefined();
  });
});
