import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { linePlugin } from "../../../../extensions/line/src/channel.js";
import { resolveCommandAuthorization } from "../../../auto-reply/command-auth.js";
import type { MsgContext } from "../../../auto-reply/templating.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import { isCronCreatorChannelOwner } from "../../../cron/creator-owner.js";
import { setActivePluginRegistry } from "../../../plugins/runtime.js";
import { createTestRegistry } from "../../../test-utils/channel-plugins.js";
import { isContactsChat, registerChannelChatOwnerCheck, storedOwnerMarkCounts } from "./inside-session.js";

/** An owner on LINE, by the real LINE plugin: a chat's key holds his id in small letters, LINE sends it with a capital. */

const OWNER = "U0123456789abcdef0123456789abcdef";
const OTHER = "Ufedcba9876543210fedcba9876543210";
const cfg = {
  channels: {
    line: { channelAccessToken: "test-token", channelSecret: "test-secret", dmPolicy: "open", allowFrom: ["*"] },
  },
  commands: { ownerAllowFrom: [`line:${OWNER}`] },
} as PlayerOneConfig;

const chatWith = (id: string) => `agent:main:line:default:direct:${id.toLowerCase()}`;

beforeAll(() => {
  // As the gateway registers it (`gateway/server.impl.ts`).
  registerChannelChatOwnerCheck((chat) =>
    isCronCreatorChannelOwner(cfg, {
      provider: chat.channel,
      senderId: chat.peerId,
      ...(chat.accountId ? { accountId: chat.accountId } : {}),
    }),
  );
});

// Before each test: the shared setup puts its default channels, without LINE, back after every one.
beforeEach(() => {
  setActivePluginRegistry(createTestRegistry([{ pluginId: "line", plugin: linePlugin, source: "test" }]));
});

afterAll(() => {
  registerChannelChatOwnerCheck(() => false);
});

describe("an owner on LINE", () => {
  it("is recognised in his own chat, whose stored mark then counts", () => {
    expect(isContactsChat(chatWith(OWNER))).toBe(false);
    expect(storedOwnerMarkCounts(chatWith(OWNER), { ownerAuthority: true, chatType: "direct" })).toBe(true);
  });

  it("is nobody else: another LINE id's chat stays a contact's", () => {
    expect(isContactsChat(chatWith(OTHER))).toBe(true);
    expect(storedOwnerMarkCounts(chatWith(OTHER), { ownerAuthority: true, chatType: "direct" })).toBe(false);
  });

  it.each([
    ["the owner's", OWNER, true],
    ["another person's", OTHER, false],
  ])("is judged as before by a live message: %s", (_name, senderId, senderIsOwner) => {
    const ctx = {
      Provider: "line",
      Surface: "line",
      SenderId: senderId,
      From: `line:${senderId}`,
      ChatType: "direct",
    } as MsgContext;

    expect(resolveCommandAuthorization({ ctx, cfg, commandAuthorized: true })).toMatchObject({ senderIsOwner });
  });

  it("is also named by an entry typed in small letters, which can only mean the same LINE account", () => {
    const typedSmall = { ...cfg, commands: { ownerAllowFrom: [`line:${OWNER.toLowerCase()}`] } } as PlayerOneConfig;
    const ownerBy = (senderId: string) => isCronCreatorChannelOwner(typedSmall, { provider: "line", senderId });

    expect(ownerBy(OWNER)).toBe(true);
    expect(ownerBy(OTHER)).toBe(false);
  });

  it("is shown by the allow list as LINE writes his id", () => {
    const format = (entry: string) => linePlugin.config.formatAllowFrom?.({ cfg, allowFrom: [entry] });

    expect(format(`line:user:${OWNER}`)).toEqual([OWNER]);
    expect(format(OWNER.toLowerCase())).toEqual([OWNER]);
    expect(format("*")).toEqual(["*"]);
  });
});
