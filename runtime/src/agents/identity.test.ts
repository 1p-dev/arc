import { describe, expect, it } from "vitest";
import { useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
import type { PlayerOneConfig } from "../config/config.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { resolveAckReaction } from "./identity.js";

// The agent's emoji is its contact card's (`agent-emoji.ts`).
useAgentCardStoreForTests();

describe("resolveAckReaction", () => {
  it("prefers account-level overrides", () => {
    const cfg: PlayerOneConfig = {
      messages: { ackReaction: "👀" },
      agents: { list: [{ id: "main" }] },
      channels: {
        slack: {
          ackReaction: "eyes",
          accounts: {
            acct1: { ackReaction: " party_parrot " },
          },
        },
      },
    };

    expect(resolveAckReaction(cfg, "main", { channel: "slack", accountId: "acct1" })).toBe("party_parrot");
  });

  it("falls back to channel-level overrides", () => {
    const cfg: PlayerOneConfig = {
      messages: { ackReaction: "👀" },
      agents: { list: [{ id: "main" }] },
      channels: {
        slack: {
          ackReaction: "eyes",
          accounts: {
            acct1: { ackReaction: "party_parrot" },
          },
        },
      },
    };

    expect(resolveAckReaction(cfg, "main", { channel: "slack", accountId: "missing" })).toBe("eyes");
  });

  it("uses the global ackReaction when channel overrides are missing", () => {
    const cfg: PlayerOneConfig = {
      messages: { ackReaction: "✅" },
      agents: { list: [{ id: "main" }] },
    };

    expect(resolveAckReaction(cfg, "main", { channel: "discord" })).toBe("✅");
  });

  it("falls back to the agent's own emoji, its card's, when global config is unset", () => {
    ensureAgentCard({ agentId: "main", name: "Tester", emoji: "🔥" });
    const cfg: PlayerOneConfig = {
      agents: { list: [{ id: "main" }] },
    };

    expect(resolveAckReaction(cfg, "main", { channel: "discord" })).toBe("🔥");
  });

  it("never reads an emoji an older build left in the registration", () => {
    const cfg = {
      agents: { list: [{ id: "main", identity: { emoji: "🔥" } }] },
    } as unknown as PlayerOneConfig;

    expect(resolveAckReaction(cfg, "main", { channel: "discord" })).toBe("👀");
  });

  it("returns the default emoji when no config is present", () => {
    const cfg: PlayerOneConfig = {};

    expect(resolveAckReaction(cfg, "main")).toBe("👀");
  });

  it("allows empty strings to disable reactions", () => {
    const cfg: PlayerOneConfig = {
      messages: { ackReaction: "👀" },
      channels: {
        telegram: {
          ackReaction: "",
        },
      },
    };

    expect(resolveAckReaction(cfg, "main", { channel: "telegram" })).toBe("");
  });
});
