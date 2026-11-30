import { afterEach, describe, expect, it } from "vitest";
import { setProcessPlayerOneAuthServiceForTest } from "./player-one-auth-process.js";
import type { PlayerOneAuthService } from "./player-one-auth-service.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { listChatViewers, type PushGatewayConnection, readPushChatFacts } from "./server-push.js";

/**
 * Who is looking at a chat, as the phone notifications read it from the live
 * connections and their message subscriptions.
 */

const CHAT = "agent:main:webchat:6f0c2d5e";

function connection(
  connId: string,
  clientId: string,
  deviceId?: string,
  role: "operator" | "node" = "operator",
): PushGatewayConnection {
  return {
    connId,
    connect: {
      role,
      client: { id: clientId, version: "1.0.0", platform: "test", mode: GATEWAY_CLIENT_MODES.UI },
      ...(deviceId ? { device: { id: deviceId, publicKey: "k", signature: "s", signedAt: 1, nonce: "n" } } : {}),
    } as PushGatewayConnection["connect"],
  };
}

function signedIn(usersByDevice: Record<string, string>): void {
  setProcessPlayerOneAuthServiceForTest({
    getUserByDeviceId: (deviceId: string) => {
      const id = usersByDevice[deviceId];
      return id ? { id, username: id, role: "admin", createdAt: "2026-11-26T10:00:00.000Z" } : null;
    },
  } as unknown as PlayerOneAuthService);
}

function viewers(connections: PushGatewayConnection[], subscribed: string[], sessionKey = CHAT) {
  return listChatViewers(
    {
      connections: () => connections,
      messageSubscribersOf: (key) => new Set(key === CHAT ? subscribed : []),
    },
    sessionKey,
  );
}

afterEach(() => {
  setProcessPlayerOneAuthServiceForTest(undefined);
});

describe("who is looking at a chat", () => {
  it("is every chat client subscribed to its messages, with the person signed in there", () => {
    signedIn({ "sams-laptop": "sam" });
    const connections = [
      connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI, "sams-laptop"),
      connection("c2", GATEWAY_CLIENT_IDS.IOS_APP, "sams-phone"),
      connection("c3", GATEWAY_CLIENT_IDS.ANDROID_APP, "alexs-phone"),
    ];
    expect(viewers(connections, ["c1", "c2", "c3"])).toEqual([
      { deviceId: "sams-laptop", userId: "sam" },
      // A phone app has no browser session: the service names its person from its registration.
      { deviceId: "sams-phone", userId: null },
      { deviceId: "alexs-phone", userId: null },
    ]);
  });

  it("names the person a phone signed in to the platform showed in its instance token", () => {
    signedIn({});
    const phone = {
      ...connection("c1", GATEWAY_CLIENT_IDS.IOS_APP, "sams-phone"),
      internal: { platformToken: { subject: "platform-person" } },
    };
    expect(viewers([phone], ["c1"])).toEqual([{ deviceId: "sams-phone", userId: "platform-person" }]);
  });

  it("leaves out a connection that is open but showing another chat", () => {
    signedIn({ "sams-laptop": "sam" });
    const connections = [connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI, "sams-laptop")];
    expect(viewers(connections, [])).toEqual([]);
    expect(viewers(connections, ["c1"], "agent:main:webchat:another")).toEqual([]);
  });

  it.each([
    ["the runtime's own connection", GATEWAY_CLIENT_IDS.GATEWAY_CLIENT],
    ["a command line", GATEWAY_CLIENT_IDS.CLI],
    ["a paired computer", GATEWAY_CLIENT_IDS.NODE_HOST],
    ["an Arc app", GATEWAY_CLIENT_IDS.APP],
  ])("does not count %s as a person reading, though it is subscribed", (_name, clientId) => {
    expect(viewers([connection("c1", clientId, "a-device")], ["c1"])).toEqual([]);
  });

  it("counts a chat client with no device as a reader nobody can name", () => {
    expect(viewers([connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI)], ["c1"])).toEqual([
      { deviceId: null, userId: null },
    ]);
  });

  it("names nobody when the gateway runs without sign-in", () => {
    expect(viewers([connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI, "sams-laptop")], ["c1"])).toEqual([
      { deviceId: "sams-laptop", userId: null },
    ]);
  });
});

describe("what kind of chat a reply finished in", () => {
  it.each([
    ["a chat in the web UI", "agent:main:webchat:6f0c2d5e", { chatKind: "chat", onChannel: false }],
    ["the main chat", "agent:main:main", { chatKind: "chat", onChannel: false }],
    ["a chat on Telegram", "agent:main:telegram:direct:12345", { chatKind: "chat", onChannel: true }],
    ["a chat on WhatsApp", "agent:main:whatsapp:direct:4915", { chatKind: "chat", onChannel: true }],
    ["a scheduled run", "agent:main:cron:nightly:run:1", { chatKind: "scheduled", onChannel: false }],
    ["a flow run", "agent:main:flowdown:invoice:run-1", { chatKind: "flow", onChannel: false }],
  ])("%s", (_name, sessionKey, expected) => {
    expect(readPushChatFacts(sessionKey)).toMatchObject({ ...expected, startedElsewhere: false, voiceCallLive: false });
  });

  it("always has a name to put in the title", () => {
    expect(readPushChatFacts("agent:main:webchat:6f0c2d5e").agentName.length).toBeGreaterThan(0);
  });
});
