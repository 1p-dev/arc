import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import {
  isChannelOwnerByIdentity,
  isExecApprovalChatOperatorSender,
  isOperatorChannelConfigSender,
} from "./exec-approval-chat-approver.js";

// Who may press Once, Always or No in a channel chat: the operator's identity
// on that channel, from the operator channel config or the paired owner.

const OWNER = "5550001";
const STRANGER = "5550999";

describe("the operator's address in the operator channel config", () => {
  const readConfig = () => ({ channels: { telegram: [{ chat_id: OWNER, label: "me" }] } });

  it("makes that sender the operator on that channel", () => {
    expect(isOperatorChannelConfigSender({ channel: "telegram", senderId: OWNER, readConfig })).toBe(true);
    expect(isOperatorChannelConfigSender({ channel: "telegram", senderId: STRANGER, readConfig })).toBe(false);
    expect(isOperatorChannelConfigSender({ channel: "discord", senderId: OWNER, readConfig })).toBe(false);
  });

  it("holds only for the account it names", () => {
    const perAccount = () => ({ channels: { telegram: { chat_id: OWNER, account: "work" } } });
    expect(
      isOperatorChannelConfigSender({
        channel: "telegram",
        accountId: "work",
        senderId: OWNER,
        readConfig: perAccount,
      }),
    ).toBe(true);
    expect(isOperatorChannelConfigSender({ channel: "telegram", senderId: OWNER, readConfig: perAccount })).toBe(false);
  });
});

describe("the paired owner", () => {
  it("is the owner the channel's commands already recognise, and nobody else", () => {
    const cfg = { commands: { ownerAllowFrom: [`telegram:${OWNER}`] } } as unknown as PlayerOneConfig;
    for (const isGroup of [false, true]) {
      expect(isChannelOwnerByIdentity({ cfg, channel: "telegram", senderId: OWNER, isGroup })).toBe(true);
      expect(isChannelOwnerByIdentity({ cfg, channel: "telegram", senderId: STRANGER, isGroup })).toBe(false);
    }
  });

  it("is nobody where every sender is allowed and no owner is named", () => {
    const cfg = { channels: { telegram: { allowFrom: ["*"] } } } as unknown as PlayerOneConfig;
    expect(
      isExecApprovalChatOperatorSender({
        cfg,
        channel: "telegram",
        senderId: STRANGER,
        isGroup: false,
        readConfig: () => ({}),
      }),
    ).toBe(false);
  });
});
