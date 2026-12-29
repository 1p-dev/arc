import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../../../src/plugins/runtime.js";
import { createTestRegistry } from "../../../../test/helpers/extensions/plugin-routing.js";
import type { PlayerOneConfig } from "../../runtime-api.js";
import { mattermostPlugin } from "../channel.js";
import {
  buildMattermostAllowedModelRefs,
  canShowAccountInMattermostModelPicker,
  parseMattermostModelPickerContext,
  renderMattermostModelSummaryView,
  renderMattermostModelsPickerView,
  renderMattermostProviderPickerView,
  resolveMattermostModelPickerCurrentModel,
  resolveMattermostModelPickerEntry,
} from "./model-picker.js";

const data = {
  byProvider: new Map<string, Set<string>>([
    ["anthropic", new Set(["claude-opus-4-5", "claude-sonnet-4-5"])],
    ["openai", new Set(["gpt-4.1", "gpt-5"])],
  ]),
  providers: ["anthropic", "openai"],
  resolvedDefault: {
    provider: "anthropic",
    model: "claude-opus-4-5",
  },
};

describe("Mattermost model picker", () => {
  it("resolves bare /model and /models entry points", () => {
    expect(resolveMattermostModelPickerEntry("/model")).toEqual({ kind: "summary" });
    expect(resolveMattermostModelPickerEntry("/models")).toEqual({ kind: "providers" });
    expect(resolveMattermostModelPickerEntry("/models OpenAI")).toEqual({
      kind: "models",
      provider: "openai",
    });
    expect(resolveMattermostModelPickerEntry("/model openai/gpt-5")).toBeNull();
  });

  it("builds the allowed model refs set", () => {
    expect(buildMattermostAllowedModelRefs(data)).toEqual(
      new Set(["anthropic/claude-opus-4-5", "anthropic/claude-sonnet-4-5", "openai/gpt-4.1", "openai/gpt-5"]),
    );
  });

  it("renders the summary view with a browse button", () => {
    const view = renderMattermostModelSummaryView({
      ownerUserId: "user-1",
      currentModel: "openai/gpt-5",
    });

    expect(view.text).toContain("Current: openai/gpt-5");
    expect(view.text).toContain("Tap below to browse models");
    expect(view.text).toContain("/oc_model <provider/model> to switch");
    expect(view.buttons[0]?.[0]?.text).toBe("Browse providers");
  });

  it("trims accidental model spacing in Mattermost current-model text", () => {
    const view = renderMattermostModelSummaryView({
      ownerUserId: "user-1",
      currentModel: " OpenAI/ gpt-5 ",
    });

    expect(view.text).toContain("Current: openai/gpt-5");
  });

  it("renders providers and models with Telegram-style navigation", () => {
    const providersView = renderMattermostProviderPickerView({
      ownerUserId: "user-1",
      data,
      currentModel: "openai/gpt-5",
    });
    const providerTexts = providersView.buttons.flat().map((button) => button.text);
    expect(providerTexts).toContain("anthropic (2)");
    expect(providerTexts).toContain("openai (2)");

    const modelsView = renderMattermostModelsPickerView({
      ownerUserId: "user-1",
      data,
      provider: "openai",
      page: 1,
      currentModel: "openai/gpt-5",
    });
    const modelTexts = modelsView.buttons.flat().map((button) => button.text);
    expect(modelsView.text).toContain("Models (openai) - 2 available");
    expect(modelTexts).toContain("gpt-5 [current]");
    expect(modelTexts).toContain("Back to providers");
  });

  it("renders unique alphanumeric action ids per button", () => {
    const modelsView = renderMattermostModelsPickerView({
      ownerUserId: "user-1",
      data,
      provider: "openai",
      page: 1,
      currentModel: "openai/gpt-5",
    });

    const ids = modelsView.buttons.flat().map((button) => button.id);
    expect(ids.every((id) => typeof id === "string" && /^[a-z0-9]+$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("parses signed picker contexts", () => {
    expect(
      parseMattermostModelPickerContext({
        oc_model_picker: true,
        action: "select",
        ownerUserId: "user-1",
        provider: "openai",
        page: 2,
        model: "gpt-5",
      }),
    ).toEqual({
      action: "select",
      ownerUserId: "user-1",
      provider: "openai",
      page: 2,
      model: "gpt-5",
    });
    expect(parseMattermostModelPickerContext({ action: "select" })).toBeNull();
  });

  it("falls back to the routed agent default model when no override is stored", async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-model-picker-"));
    try {
      const cfg: PlayerOneConfig = {
        session: {
          store: path.join(testDir, "{agentId}.json"),
        },
        agents: {
          defaults: {
            model: "anthropic/claude-opus-4-5",
          },
          list: [
            {
              id: "support",
              model: "openai/gpt-5",
            },
          ],
        },
      };
      const providerData = {
        byProvider: new Map<string, Set<string>>([
          ["anthropic", new Set(["claude-opus-4-5"])],
          ["openai", new Set(["gpt-5"])],
        ]),
        providers: ["anthropic", "openai"],
        resolvedDefault: {
          provider: "openai",
          model: "gpt-5",
        },
      };

      expect(
        resolveMattermostModelPickerCurrentModel({
          cfg,
          route: {
            agentId: "support",
            sessionKey: "agent:support:main",
          },
          data: providerData,
        }),
      ).toBe("openai/gpt-5");
    } finally {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("omits trailing account selectors on stored model overrides in Mattermost current-model resolution and views", () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-model-picker-override-"));
    try {
      const storeFile = path.join(testDir, "support.json");
      fs.writeFileSync(
        storeFile,
        JSON.stringify({
          "agent:support:main": {
            sessionId: "sid-mm-override",
            updatedAt: 1,
            providerOverride: "openai",
            modelOverride: "gpt-5@openai:team/alice@example.com",
          },
        }),
      );
      const cfg: PlayerOneConfig = {
        session: {
          store: path.join(testDir, "{agentId}.json"),
        },
      };

      const resolved = resolveMattermostModelPickerCurrentModel({
        cfg,
        route: {
          agentId: "support",
          sessionKey: "agent:support:main",
        },
        data,
      });
      expect(resolved).toBe("openai/gpt-5");

      const summary = renderMattermostModelSummaryView({
        ownerUserId: "user-1",
        currentModel: "openai/gpt-5@openai:team/alice@example.com",
      });
      expect(summary.text).toContain("Current: openai/gpt-5");
      expect(summary.text).not.toContain("team/alice");
      expect(summary.text).not.toContain("@openai:");

      const modelsView = renderMattermostModelsPickerView({
        ownerUserId: "user-1",
        data,
        provider: "openai",
        page: 1,
        currentModel: "openai/gpt-5@openai:team/alice@example.com",
      });
      expect(modelsView.text).toContain("Current: openai/gpt-5");
      expect(modelsView.text).not.toContain("team/alice");
      expect(modelsView.buttons.flat().map((button) => button.text)).toContain("gpt-5 [current]");
    } finally {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("shows stored account selectors in Mattermost picker views for a direct non-sandboxed owner DM and keeps them hidden for groups, sandboxed chats, and non-owners", () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-model-picker-owner-account-"));
    setActivePluginRegistry(createTestRegistry([{ pluginId: "mattermost", source: "test", plugin: mattermostPlugin }]));
    try {
      const storeFile = path.join(testDir, "support.json");
      fs.writeFileSync(
        storeFile,
        JSON.stringify({
          "agent:support:mattermost:default:direct:owner-1": {
            sessionId: "sid-mm-owner-dm",
            updatedAt: 1,
            providerOverride: "openai",
            modelOverride: "gpt-5@openai:team/alice@example.com",
          },
        }),
      );
      const ownerCfg: PlayerOneConfig = {
        commands: { ownerAllowFrom: ["mattermost:owner-1"] },
        session: { store: path.join(testDir, "{agentId}.json") },
      };

      const ownerAllowed = canShowAccountInMattermostModelPicker({
        cfg: ownerCfg,
        accountId: "default",
        senderId: "owner-1",
        kind: "direct",
        chatType: "direct",
        agentId: "support",
        sessionKey: "agent:support:mattermost:default:direct:owner-1",
      });
      expect(ownerAllowed).toBe(true);

      const ownerResolved = resolveMattermostModelPickerCurrentModel({
        cfg: ownerCfg,
        route: { agentId: "support", sessionKey: "agent:support:mattermost:default:direct:owner-1" },
        data,
        preserveAccount: ownerAllowed,
      });
      expect(ownerResolved).toBe("openai/gpt-5@openai:team/alice@example.com");

      const ownerSummary = renderMattermostModelSummaryView({
        ownerUserId: "owner-1",
        currentModel: ownerResolved,
        preserveAccount: ownerAllowed,
      });
      expect(ownerSummary.text).toContain("Current: openai/gpt-5@openai:team/alice@example.com");

      const ownerModels = renderMattermostModelsPickerView({
        ownerUserId: "owner-1",
        data,
        provider: "openai",
        page: 1,
        currentModel: ownerResolved,
        preserveAccount: ownerAllowed,
      });
      expect(ownerModels.text).toContain("Current: openai/gpt-5@openai:team/alice@example.com");
      expect(ownerModels.buttons.flat().map((button) => button.text)).toContain("gpt-5 [current]");

      // Non-owner DM, group/channel chat, and sandboxed owner DM all stay hidden.
      expect(
        canShowAccountInMattermostModelPicker({
          cfg: ownerCfg,
          accountId: "default",
          senderId: "stranger-2",
          kind: "direct",
          chatType: "direct",
          agentId: "support",
          sessionKey: "agent:support:mattermost:default:direct:stranger-2",
        }),
      ).toBe(false);
      expect(
        canShowAccountInMattermostModelPicker({
          cfg: ownerCfg,
          accountId: "default",
          senderId: "owner-1",
          kind: "channel",
          chatType: "channel",
          agentId: "support",
          sessionKey: "agent:support:mattermost:channel:chan-1",
        }),
      ).toBe(false);
      expect(
        canShowAccountInMattermostModelPicker({
          cfg: { ...ownerCfg, agents: { defaults: { sandbox: { mode: "all" } } } },
          accountId: "default",
          senderId: "owner-1",
          kind: "direct",
          chatType: "direct",
          agentId: "support",
          sessionKey: "agent:support:mattermost:default:direct:owner-1",
        }),
      ).toBe(false);
      expect(
        resolveMattermostModelPickerCurrentModel({
          cfg: ownerCfg,
          route: { agentId: "support", sessionKey: "agent:support:mattermost:default:direct:owner-1" },
          data,
          preserveAccount: false,
        }),
      ).toBe("openai/gpt-5");
    } finally {
      resetPluginRuntimeStateForTest();
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });
});
