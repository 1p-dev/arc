import { beforeAll, describe, expect, it } from "vitest";
import {
  SIGNED_CHANNEL_ID_CONTEXT_KEY,
  buildButtonProps,
  readSignedChannelId,
  setInteractionSecret,
} from "./interactions.js";

describe("mattermost signed channel id", () => {
  // Buttons are HMAC-signed at build time, so the module needs its per-account
  // secret before it will render one.
  beforeAll(() => {
    setInteractionSecret("acct", "test-bot-token");
  });

  it("names the context key", () => {
    expect(SIGNED_CHANNEL_ID_CONTEXT_KEY).toBe("__player_one_channel_id");
  });

  it("signs new buttons with the key", () => {
    const props = buildButtonProps({
      callbackUrl: "https://example.invalid/cb",
      accountId: "acct",
      channelId: "chan-1",
      buttons: [{ id: "approve", text: "Approve" }],
    }) as { attachments: Array<{ actions: Array<{ integration: { context: Record<string, unknown> } }> }> };
    const context = props.attachments[0]?.actions[0]?.integration.context;
    expect(context?.__player_one_channel_id).toBe("chan-1");
  });

  it("reads the channel id back from a post", () => {
    expect(readSignedChannelId({ __player_one_channel_id: "chan-1" })).toBe("chan-1");
    // Whitespace is trimmed, because the comparison downstream is an equality
    // check against the payload's channel_id.
    expect(readSignedChannelId({ __player_one_channel_id: "  chan-1 " })).toBe("chan-1");
    // Controls: absent, wrong-typed and empty all read as "not signed", which
    // is the branch that SKIPS the mismatch refusal rather than failing it.
    expect(readSignedChannelId({})).toBe("");
    expect(readSignedChannelId({ __player_one_channel_id: 7 })).toBe("");
    expect(readSignedChannelId({ __player_one_channel_id: "   " })).toBe("");
  });
});
