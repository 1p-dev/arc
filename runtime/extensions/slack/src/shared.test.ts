import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ResolvedSlackAccount } from "./accounts.js";
import type { PlayerOneConfig } from "./runtime-api.js";
import {
  buildSlackSetupLines,
  isSlackPluginAccountConfigured,
  isSlackSetupAccountConfigured,
  slackConfigAdapter,
} from "./shared.js";

type SlackManifest = {
  display_information?: {
    name?: string;
    description?: string;
  };
  features?: {
    bot_user?: {
      display_name?: string;
    };
    slash_commands?: Array<{
      command?: string;
      description?: string;
    }>;
    [key: string]: unknown;
  };
  oauth_config?: {
    scopes?: {
      bot?: string[];
    };
  };
  settings?: {
    socket_mode_enabled?: boolean;
    interactivity?: { is_enabled?: boolean };
    token_rotation_enabled?: boolean;
    event_subscriptions?: {
      bot_events?: string[];
    };
  };
};

function readGeneratedManifest(botName?: string): SlackManifest {
  const manifestJson = botName === undefined ? buildSlackSetupLines().at(-1) : buildSlackSetupLines(botName).at(-1);
  if (!manifestJson) {
    throw new Error("Slack setup did not include a manifest");
  }
  return JSON.parse(manifestJson) as SlackManifest;
}

function slackAccount(config: Record<string, unknown>): ResolvedSlackAccount {
  return {
    accountId: "default",
    enabled: true,
    botTokenSource: "config",
    appTokenSource: "config",
    userTokenSource: "none",
    config,
  } as ResolvedSlackAccount;
}

describe("slackConfigAdapter", () => {
  it("prefers top-level allowFrom with legacy nested fallback", () => {
    const resolveAllowFrom = slackConfigAdapter.resolveAllowFrom;
    if (!resolveAllowFrom) {
      throw new Error("slack resolveAllowFrom unavailable");
    }
    const resolve = (slack: NonNullable<PlayerOneConfig["channels"]>["slack"]) =>
      resolveAllowFrom({
        cfg: { channels: { slack } } as PlayerOneConfig,
        accountId: "default",
      });

    expect(
      resolve({
        allowFrom: ["U_TOP"],
        dm: { allowFrom: ["U_LEGACY"] },
      }),
    ).toEqual(["U_TOP"]);
    expect(resolve({ dm: { allowFrom: ["U_LEGACY"] } })).toEqual(["U_LEGACY"]);
  });
});

describe("buildSlackSetupLines", () => {
  it("names a new app Arc by default and as the fallback, and keeps the /player-one command", () => {
    for (const manifest of [readGeneratedManifest(), readGeneratedManifest("   ")]) {
      expect(manifest.display_information?.name).toBe("Arc");
      expect(manifest.display_information?.description).toBe("Slack connector for Arc");
      expect(manifest.features?.bot_user?.display_name).toBe("Arc");
      expect(manifest.features?.slash_commands).toContainEqual({
        command: "/player-one",
        description: "Send a message to Arc",
        should_escape: false,
      });
    }
  });

  it("tells an existing app to keep its own name when its manifest is replaced", () => {
    const existingAppLine = buildSlackSetupLines().find((line) => line.startsWith("Existing app:"));

    expect(existingAppLine).toContain("keep the app's own name and bot display name");
    expect(existingAppLine).toContain("Player One");
  });

  it("guides users through Slack's current app creation choices", () => {
    const guidance = buildSlackSetupLines().join("\n");

    expect(guidance).toContain("AI agent");
    expect(guidance).toContain("Starter app");
    expect(guidance).toContain("From a manifest");
    expect(guidance).toContain("Blank app");
    expect(guidance).toContain("Select your workspace, choose JSON");
    expect(guidance).toContain("paste the generated manifest");
    expect(guidance).toContain("review it");
    expect(guidance).toContain("connections:write");
    expect(guidance).toContain("Reinstall to Workspace");
    expect(guidance).toContain("Leave token rotation off");
    expect(guidance).toContain("same Slack app and workspace");
    expect(guidance).toContain("App Manifest");
    expect(guidance).toContain("xapp-");
    expect(guidance).toContain("xoxb-");
  });

  it("subscribes to the channel lifecycle events Player One handles", () => {
    const manifest = readGeneratedManifest();

    expect(manifest.settings?.event_subscriptions?.bot_events).toEqual(
      expect.arrayContaining(["channel_created", "channel_id_changed", "channel_rename"]),
    );
  });

  it("keeps Slack token rotation off because Player One uses static tokens", () => {
    const manifest = readGeneratedManifest();

    expect(manifest.settings?.socket_mode_enabled).toBe(true);
    expect(manifest.settings?.token_rotation_enabled).toBe(false);
  });

  it("includes the scopes used by channel and direct-message flows", () => {
    const botScopes = readGeneratedManifest().oauth_config?.scopes?.bot;

    expect(botScopes).toEqual(
      expect.arrayContaining([
        "channels:read",
        "groups:read",
        "im:history",
        "im:read",
        "im:write",
        "mpim:history",
        "mpim:read",
        "mpim:write",
        "reactions:read",
        "reactions:write",
      ]),
    );
  });

  // #904: an app made from this manifest rendered no button presses back to
  // Player One (interactivity off) and posted every message as the app rather than
  // the agent (no chat:write.customize).
  it("turns interactivity on, so button presses reach Player One over the socket", () => {
    expect(readGeneratedManifest().settings?.interactivity).toEqual({ is_enabled: true });
  });

  it("asks for chat:write.customize, so messages can show the agent's name", () => {
    expect(readGeneratedManifest().oauth_config?.scopes?.bot).toContain("chat:write.customize");
  });

  // The slack-connect skill shows the operator the same manifest; a copy across
  // the wire, so pinned here rather than imported.
  it("is the manifest the slack-connect skill gives the operator", () => {
    const skill = readFileSync(new URL("../../../assets/skills/slack-connect/SKILL.md", import.meta.url), "utf8");
    const skillManifest = [...skill.matchAll(/```json\n([\s\S]*?)\n```/g)]
      .map((match) => JSON.parse(match[1] ?? "{}") as SlackManifest)
      .find((block) => block.oauth_config !== undefined);

    expect(skillManifest).toEqual(readGeneratedManifest());
  });

  it("does not add Slack Agent View features", () => {
    const manifest = readGeneratedManifest();
    const botScopes = manifest.oauth_config?.scopes?.bot ?? [];

    expect(botScopes).not.toContain("assistant:write");
    expect(manifest.features).not.toHaveProperty("agent_view");
  });

  it("recognises configured Socket Mode SecretRefs", () => {
    const account = slackAccount({
      botToken: { source: "vault", provider: "player-one", id: "slack-bot" },
      appToken: { source: "vault", provider: "player-one", id: "slack-app" },
    });

    expect(isSlackPluginAccountConfigured(account)).toBe(true);
    expect(isSlackSetupAccountConfigured(account)).toBe(true);
  });

  it("recognises configured HTTP mode without an app token", () => {
    const account = slackAccount({
      mode: "http",
      botToken: { source: "vault", provider: "player-one", id: "slack-bot" },
      signingSecret: { source: "vault", provider: "player-one", id: "slack-signing" },
    });

    expect(isSlackPluginAccountConfigured(account)).toBe(true);
    expect(isSlackSetupAccountConfigured(account)).toBe(true);
  });
});
