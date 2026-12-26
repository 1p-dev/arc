/** Which channels a message can be the owner's on: one rule (`channels/operator/inbound-authority.ts`) for them all. */
import { describe, expect, it } from "vitest";
import { arrivedWithoutOperatorAuthority } from "../channels/operator/inbound-authority.js";
import type { PlayerOneConfig } from "../config/config.js";
import { isChannelOperatorIdentity } from "../infra/exec-approval-chat-approver.js";
import { resolveCommandAuthorization } from "./command-auth.js";
import { ownerEntriesForChannel } from "./owner-allow-from.js";
import type { MsgContext } from "./templating.js";

const ID = "owner-id";

const authorize = (channel: string, extra: Partial<MsgContext> = {}, commands: Record<string, unknown> = {}) =>
  resolveCommandAuthorization({
    ctx: {
      Provider: channel,
      Surface: channel,
      From: `${channel}:${ID}`,
      SenderId: ID,
      ChatType: "direct",
      ...extra,
    } as MsgContext,
    cfg: { channels: {}, commands } as unknown as PlayerOneConfig,
    commandAuthorized: true,
  });

describe("the channels an owner can write from", () => {
  it.each([
    ["telegram", [ID]],
    ["irc", []],
    ["email", []],
  ])("reads the owner entries for %s", (channel, expected) => {
    const channelOf = (prefix: string) => prefix.toLowerCase();
    for (const raw of [[`${channel}:${ID}`], [ID]]) {
      expect(ownerEntriesForChannel({ raw, providerId: channel, configuredChannels: [channel], channelOf })).toEqual(
        expected,
      );
    }
    // With no channel named, the prompt's owner line lists the same ids.
    expect(
      ownerEntriesForChannel({
        raw: [`${channel}:${ID}`],
        providerId: undefined,
        configuredChannels: [channel],
        channelOf,
      }),
    ).toEqual(expected);
  });

  it.each([
    ["telegram", true],
    ["irc", false],
    ["email", false],
  ])("lets a session's owner stamp count on %s: %s", (channel, isOwner) => {
    expect(authorize(channel, { SessionOwnerAuthority: true }).senderIsOwner).toBe(isOwner);
  });

  it("keeps the commands an IRC sender is allowed", () => {
    const result = authorize("irc", {}, { allowFrom: { irc: [ID] } });
    expect(result.isAuthorizedSender).toBe(true);
    expect(result.senderIsOwner).toBe(false);
  });

  it("keeps the owner's own turn that only delivers to IRC", () => {
    const result = authorize("cron-event", { TrustedRunAuthority: "owner", OriginatingChannel: "irc" });
    expect(result.senderIsOwner).toBe(true);
  });

  it.each([
    ["telegram", true],
    ["irc", false],
    ["email", false],
  ])("reads the operator's contact card for approvals on %s: %s", (channel, isOperator) => {
    const readConfig = () => ({ channels: { [channel]: [{ address: ID }] } });
    expect(isChannelOperatorIdentity({ channel, senderId: ID, readConfig })).toBe(isOperator);
    expect(isChannelOperatorIdentity({ channel, provider: channel, surface: channel, senderId: ID, readConfig })).toBe(
      isOperator,
    );
  });

  it("reads the channel a message arrived on, and none as no answer", () => {
    expect(arrivedWithoutOperatorAuthority({ provider: "webchat", surface: "IRC" })).toBe(true);
    expect(arrivedWithoutOperatorAuthority({ provider: "webchat", surface: "webchat" })).toBe(false);
    expect(arrivedWithoutOperatorAuthority({})).toBe(false);
  });
});
