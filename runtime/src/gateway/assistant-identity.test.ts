import { describe, expect, it } from "vitest";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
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
  useAgentCardStoreForTests();

  const withAgents = (...list: Array<Record<string, unknown>>): PlayerOneConfig =>
    ({ agents: { list } }) as PlayerOneConfig;

  it("answers Ready for a main agent with no name of its own", () => {
    expect(resolveAssistantIdentity({ cfg: {}, agentId: "main" }).name).toBe("Ready");
    expect(resolveAssistantIdentity({ cfg: withAgents({ id: "main", default: true }) }).name).toBe("Ready");
  });

  // The name lives on the agent's contact card (36c23b5cd3); the registration's
  // old name fields are kept on disk for a rollback and never read.
  it("keeps the name on the main agent's card, and reads neither old registration field", () => {
    const olderInstall = withAgents({ id: "main", default: true, name: "Player One", identity: { name: "Easy" } });
    expect(resolveAssistantIdentity({ cfg: olderInstall }).name).toBe("Ready");
    nameAgentsForTests({ main: "Nova" });
    expect(resolveAssistantIdentity({ cfg: olderInstall }).name).toBe("Nova");
  });

  it("names any other unnamed agent by its id, as every reader of the card does", () => {
    const cfg = withAgents({ id: "main", default: true }, { id: "helper" });
    expect(resolveAssistantIdentity({ cfg, agentId: "helper" }).name).toBe("helper");
  });
});
