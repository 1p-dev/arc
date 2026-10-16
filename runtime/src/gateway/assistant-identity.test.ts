import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { DEFAULT_ASSISTANT_IDENTITY, resolveAssistantIdentity } from "./assistant-identity.js";

describe("resolveAssistantIdentity avatar normalization", () => {
  it("drops sentence-like avatar placeholders", () => {
    const cfg: PlayerOneConfig = {
      ui: {
        assistant: {
          avatar: "workspace-relative path, http(s) URL, or data URI",
        },
      },
    };

    expect(resolveAssistantIdentity({ cfg, workspaceDir: "" }).avatar).toBe(DEFAULT_ASSISTANT_IDENTITY.avatar);
  });

  it("keeps short text avatars", () => {
    const cfg: PlayerOneConfig = {
      ui: {
        assistant: {
          avatar: "PS",
        },
      },
    };

    expect(resolveAssistantIdentity({ cfg, workspaceDir: "" }).avatar).toBe("PS");
  });

  it("keeps path avatars", () => {
    const cfg: PlayerOneConfig = {
      ui: {
        assistant: {
          avatar: "avatars/player-one.png",
        },
      },
    };

    expect(resolveAssistantIdentity({ cfg, workspaceDir: "" }).avatar).toBe("avatars/player-one.png");
  });
});

describe("resolveAssistantIdentity names an unnamed main agent Ready (operator ruling, 2026-10-16)", () => {
  const withAgents = (...list: Array<Record<string, unknown>>): PlayerOneConfig =>
    ({ agents: { list } }) as PlayerOneConfig;

  it("answers Ready for a main agent with no name of its own", () => {
    expect(resolveAssistantIdentity({ cfg: {}, agentId: "main" }).name).toBe("Ready");
    expect(resolveAssistantIdentity({ cfg: withAgents({ id: "main", default: true }) }).name).toBe("Ready");
  });

  it("keeps a name the main agent already has, in either field", () => {
    const named = withAgents({ id: "main", default: true, identity: { name: "Nova" } });
    expect(resolveAssistantIdentity({ cfg: named }).name).toBe("Nova");
    const olderInstall = withAgents({ id: "main", default: true, name: "Player One" });
    expect(resolveAssistantIdentity({ cfg: olderInstall }).name).toBe("Player One");
  });

  it("leaves any other unnamed agent on the generic fallback", () => {
    const cfg = withAgents({ id: "main", default: true }, { id: "helper" });
    expect(resolveAssistantIdentity({ cfg, agentId: "helper" }).name).toBe(DEFAULT_ASSISTANT_IDENTITY.name);
  });
});
