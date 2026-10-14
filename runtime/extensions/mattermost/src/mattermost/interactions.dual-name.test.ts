import { beforeAll, describe, expect, it } from "vitest";
import {
  LEGACY_SIGNED_CHANNEL_ID_CONTEXT_KEY,
  SIGNED_CHANNEL_ID_CONTEXT_KEY,
  buildButtonProps,
  readSignedChannelId,
  setInteractionSecret,
} from "./interactions.js";

/**
 * R2 lane C: the signed channel id in a Mattermost button context is
 * dual-named.
 *
 * The context travels inside the posted message's `props.attachments` and comes
 * back exactly as it left when the button is clicked, so a post made under the
 * old key is clicked under the old key. The HMAC is computed over whatever
 * context the button carries and re-computed over whatever arrives, so the key
 * name is not part of the signature scheme -- which is precisely why the reader
 * can take either key without weakening the check.
 *
 * New buttons carry the Player One key only. Reading is through
 * `readSignedChannelId`, the one place that knows both spellings, so the
 * channel-mismatch refusal keeps working for every post already in a channel.
 */
describe("mattermost signed channel id: easy emitted, openclaw accepted", () => {
  // Buttons are HMAC-signed at build time, so the module needs its per-account
  // secret before it will render one.
  beforeAll(() => {
    setInteractionSecret("acct", "test-bot-token");
  });

  it("names both spellings", () => {
    expect(SIGNED_CHANNEL_ID_CONTEXT_KEY).toBe("__player_one_channel_id");
    expect(LEGACY_SIGNED_CHANNEL_ID_CONTEXT_KEY).toBe("__player_one_channel_id");
  });

  it("signs new buttons with the Player One key", () => {
    const props = buildButtonProps({
      callbackUrl: "https://example.invalid/cb",
      accountId: "acct",
      channelId: "chan-1",
      buttons: [{ id: "approve", text: "Approve" }],
    }) as { attachments: Array<{ actions: Array<{ integration: { context: Record<string, unknown> } }> }> };
    const context = props.attachments[0]?.actions[0]?.integration.context;
    expect(context?.__player_one_channel_id).toBe("chan-1");
    expect(context?.__player_one_channel_id).toBeUndefined();
  });

  it("reads the channel id back from a post made under either key", () => {
    expect(readSignedChannelId({ __player_one_channel_id: "chan-1" })).toBe("chan-1");
    expect(readSignedChannelId({ __player_one_channel_id: "chan-1" })).toBe("chan-1");
    // Whitespace is trimmed either way, because the comparison downstream is
    // an equality check against the payload's channel_id.
    expect(readSignedChannelId({ __player_one_channel_id: "  chan-1 " })).toBe("chan-1");
    // Controls: absent, wrong-typed and empty all read as "not signed", which
    // is the branch that SKIPS the mismatch refusal rather than failing it.
    expect(readSignedChannelId({})).toBe("");
    expect(readSignedChannelId({ __player_one_channel_id: 7 })).toBe("");
    expect(readSignedChannelId({ __player_one_channel_id: "   " })).toBe("");
  });
});
