/**
 * One build of a message's turn-origin input (`message-turn-origin.ts`). A-1125-15: the /acp gate copied the ACP
 * dispatch's build; both now read the turn through this, so they cannot drift apart.
 */
import { describe, expect, it, vi } from "vitest";

const readTurnOrigin = vi.hoisted(() => vi.fn((_run: unknown) => ({ origin: "operator" })));
vi.mock("../../agents/turn-origin.js", () => ({ readTurnOrigin }));

const { messageTurnChannel, readMessageTurnOrigin } = await import("./message-turn-origin.js");

describe("a message's turn origin", () => {
  it("reads the channel as the originating channel, then the surface, then the provider", () => {
    expect(messageTurnChannel({ OriginatingChannel: "telegram", Surface: "webchat", Provider: "x" })).toBe("telegram");
    expect(messageTurnChannel({ Surface: "webchat", Provider: "x" })).toBe("webchat");
    expect(messageTurnChannel({ Provider: "x" })).toBe("x");
    expect(messageTurnChannel({})).toBeUndefined();
  });

  it("passes the session, the declared provenance, the owner verdict and the channel, and nothing else", () => {
    const provenance = { kind: "external_user", sourceChannel: "arc-app", origin: "operator" } as const;
    const result = readMessageTurnOrigin({
      sessionKey: "agent:main:main",
      ctx: { InputProvenance: provenance, Surface: "webchat" },
      sender: { senderIsOwner: true, ownerAuthoritySource: "connection" },
    });
    expect(result).toEqual({ origin: "operator" });
    expect(readTurnOrigin).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      inputProvenance: provenance,
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      messageChannel: "webchat",
    });
  });
});
