import { describe, expect, it } from "vitest";
import {
  SLACK_REPLY_BUTTON_ACTION_ID,
  SLACK_REPLY_SELECT_ACTION_ID,
  buildSlackInteractiveBlocks,
  isSlackReplyActionId,
} from "./blocks-render.js";
import { SLACK_EXTERNAL_ARG_MENU_PREFIX, createSlackExternalArgMenuStore } from "./monitor/external-arg-menu-store.js";

/**
 * Slack's interactive ids are wire values Slack keeps: an `action_id` and a
 * `block_id` are written into a message that sits in a channel indefinitely.
 *
 * The reply ids are matched by `isSlackReplyActionId` rather than by equality
 * checks at the call site, so there is one place that knows them. The
 * external-arg-menu block id carries a lookup TOKEN after its prefix.
 *
 * The `player_one_reply_buttons_N` / `player_one_reply_select_N` block ids are
 * matched by the confirmation rewrite against the blocks of the SAME inbound
 * message, so both sides always come off one wire payload.
 */
describe("slack reply action ids", () => {
  it("names the reply action ids", () => {
    expect(SLACK_REPLY_BUTTON_ACTION_ID).toBe("player-one:reply_button");
    expect(SLACK_REPLY_SELECT_ACTION_ID).toBe("player-one:reply_select");
  });

  it("recognises a click on a reply block", () => {
    for (const id of ["player-one:reply_button", "player-one:reply_select"]) {
      expect(isSlackReplyActionId(id), id).toBe(true);
    }
    // Controls: a plugin's own action id is not a reply id, and neither is a
    // near miss on the prefix.
    expect(isSlackReplyActionId("player_one_cmdarg")).toBe(false);
    expect(isSlackReplyActionId("player-one:reply_buttons")).toBe(false);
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
    expect(isSlackReplyActionId("player-one:reply_button:2")).toBe(true);
    expect(isSlackReplyActionId("player-one:reply_button:x")).toBe(false);
    expect(isSlackReplyActionId("codex:1")).toBe(false);
  });

  it("recognises a click on a reply block posted before the rename", () => {
    // Literal on purpose: these ids already sit in posted messages.
    for (const id of ["easy:reply_button:1", "openclaw:reply_button", "easy:reply_select"]) {
      expect(isSlackReplyActionId(id), id).toBe(true);
    }
    expect(isSlackReplyActionId("easy:reply_buttons")).toBe(false);
    expect(isSlackReplyActionId("other:reply_button")).toBe(false);
  });

  it("renders new messages under the reply action ids and block ids", () => {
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
    expect(buttonBlock?.elements?.[0]?.action_id).toBe("player-one:reply_button:0");
    expect(selectBlock?.elements?.[0]?.action_id).toBe("player-one:reply_select");
  });
});

describe("slack external arg menu block id", () => {
  it("names the prefix", () => {
    expect(SLACK_EXTERNAL_ARG_MENU_PREFIX).toBe("player_one_cmdarg_ext:");
  });

  it("reads the token back from a prefixed block id", () => {
    const store = createSlackExternalArgMenuStore();
    const token = store.create({ choices: [{ label: "a", value: "a" }], userId: "U1" });
    expect(store.readToken(`${SLACK_EXTERNAL_ARG_MENU_PREFIX}${token}`)).toBe(token);
    expect(store.get(token)?.userId).toBe("U1");
    // Controls: an unprefixed block id and a malformed token are still refused,
    // which is what stops the menu becoming a lookup oracle.
    expect(store.readToken(token)).toBeUndefined();
    expect(store.readToken(`${SLACK_EXTERNAL_ARG_MENU_PREFIX}short`)).toBeUndefined();
    expect(store.readToken(`player_one_cmdarg_extra:${token}`)).toBeUndefined();
  });
});
