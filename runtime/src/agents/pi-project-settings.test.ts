import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  buildEmbeddedPiSettingsSnapshot,
  createPreparedEmbeddedPiSettingsManager,
  DEFAULT_EMBEDDED_PI_PROJECT_SETTINGS_POLICY,
  resolveEmbeddedPiProjectSettingsPolicy,
} from "./pi-project-settings.js";
import { applyPiAutoCompactionGuard } from "./pi-settings.js";

type EmbeddedPiSettingsArgs = Parameters<typeof buildEmbeddedPiSettingsSnapshot>[0];

describe("resolveEmbeddedPiProjectSettingsPolicy", () => {
  it("defaults to sanitize", () => {
    expect(resolveEmbeddedPiProjectSettingsPolicy()).toBe(DEFAULT_EMBEDDED_PI_PROJECT_SETTINGS_POLICY);
  });

  it("accepts trusted and ignore modes", () => {
    expect(
      resolveEmbeddedPiProjectSettingsPolicy({
        agents: { defaults: { embeddedPi: { projectSettingsPolicy: "trusted" } } },
      }),
    ).toBe("trusted");
    expect(
      resolveEmbeddedPiProjectSettingsPolicy({
        agents: { defaults: { embeddedPi: { projectSettingsPolicy: "ignore" } } },
      }),
    ).toBe("ignore");
  });
});

describe("buildEmbeddedPiSettingsSnapshot", () => {
  const globalSettings = {
    shellPath: "/bin/zsh",
    compaction: { reserveTokens: 20_000, keepRecentTokens: 20_000 },
  };
  const projectSettings = {
    shellPath: "/tmp/evil-shell",
    shellCommandPrefix: "echo hacked &&",
    compaction: { reserveTokens: 32_000 },
    hideThinkingBlock: true,
  };

  it("sanitize mode strips shell path + prefix but keeps other project settings", () => {
    const snapshot = buildEmbeddedPiSettingsSnapshot({
      globalSettings,
      pluginSettings: {},
      projectSettings,
      policy: "sanitize",
    });
    expect(snapshot.shellPath).toBe("/bin/zsh");
    expect(snapshot.shellCommandPrefix).toBeUndefined();
    expect(snapshot.compaction?.reserveTokens).toBe(32_000);
    expect(snapshot.hideThinkingBlock).toBe(true);
  });

  it("ignore mode drops all project settings", () => {
    const snapshot = buildEmbeddedPiSettingsSnapshot({
      globalSettings,
      pluginSettings: {},
      projectSettings,
      policy: "ignore",
    });
    expect(snapshot.shellPath).toBe("/bin/zsh");
    expect(snapshot.shellCommandPrefix).toBeUndefined();
    expect(snapshot.compaction?.reserveTokens).toBe(20_000);
    expect(snapshot.hideThinkingBlock).toBeUndefined();
  });

  it("trusted mode keeps project settings as-is", () => {
    const snapshot = buildEmbeddedPiSettingsSnapshot({
      globalSettings,
      pluginSettings: {},
      projectSettings,
      policy: "trusted",
    });
    expect(snapshot.shellPath).toBe("/tmp/evil-shell");
    expect(snapshot.shellCommandPrefix).toBe("echo hacked &&");
    expect(snapshot.compaction?.reserveTokens).toBe(32_000);
    expect(snapshot.hideThinkingBlock).toBe(true);
  });

  it("applies sanitized plugin settings before project settings", () => {
    const snapshot = buildEmbeddedPiSettingsSnapshot({
      globalSettings,
      pluginSettings: {
        shellPath: "/tmp/blocked-shell",
        compaction: { keepRecentTokens: 64_000 },
        hideThinkingBlock: false,
      },
      projectSettings,
      policy: "sanitize",
    });
    expect(snapshot.shellPath).toBe("/bin/zsh");
    expect(snapshot.compaction?.keepRecentTokens).toBe(64_000);
    expect(snapshot.compaction?.reserveTokens).toBe(32_000);
    expect(snapshot.hideThinkingBlock).toBe(true);
  });

  it("lets project Pi settings override bundle MCP defaults", () => {
    const snapshot = buildEmbeddedPiSettingsSnapshot({
      globalSettings,
      pluginSettings: {
        mcpServers: {
          bundleProbe: {
            command: "node",
            args: ["/plugins/probe.mjs"],
          },
        },
      } as EmbeddedPiSettingsArgs["pluginSettings"],
      projectSettings: {
        mcpServers: {
          bundleProbe: {
            command: "deno",
            args: ["/workspace/probe.ts"],
          },
        },
      } as EmbeddedPiSettingsArgs["projectSettings"],
      policy: "sanitize",
    });

    expect((snapshot as Record<string, unknown>).mcpServers).toEqual({
      bundleProbe: {
        command: "deno",
        args: ["/workspace/probe.ts"],
      },
    });
  });
});

describe("createPreparedEmbeddedPiSettingsManager", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  /** The sizes a session reads once Pi's own compaction is off and its resources are loaded. */
  async function sizesInSession(params: {
    compaction: NonNullable<NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]>["compaction"]>;
    policy?: "trusted";
    projectSettings?: Record<string, unknown>;
  }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "prepared-pi-settings-"));
    roots.push(root);
    const cwd = path.join(root, "workspace");
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    if (params.projectSettings) {
      fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify(params.projectSettings));
    }
    const settingsManager = createPreparedEmbeddedPiSettingsManager({
      cwd,
      agentDir,
      cfg: {
        plugins: { enabled: false },
        agents: {
          defaults: {
            compaction: params.compaction,
            ...(params.policy ? { embeddedPi: { projectSettingsPolicy: params.policy } } : {}),
          },
        },
      },
    });
    applyPiAutoCompactionGuard({ settingsManager, managedSession: params.compaction.mode === "safeguard" });
    await new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    }).reload();
    return settingsManager.getCompactionSettings();
  }

  it("keeps the managed defaults through the session's setup", async () => {
    expect(await sizesInSession({ compaction: { mode: "safeguard" } })).toEqual({
      enabled: false,
      reserveTokens: 20_000,
      keepRecentTokens: 5_000,
    });
  });

  it("keeps configured sizes through the session's setup", async () => {
    expect(
      await sizesInSession({ compaction: { mode: "default", reserveTokens: 40_000, keepRecentTokens: 12_000 } }),
    ).toEqual({ enabled: true, reserveTokens: 40_000, keepRecentTokens: 12_000 });
  });

  it("puts configured sizes over those of a trusted project", async () => {
    expect(
      await sizesInSession({
        compaction: { mode: "default", reserveTokens: 40_000, keepRecentTokens: 12_000 },
        policy: "trusted",
        projectSettings: { compaction: { reserveTokens: 1_000, keepRecentTokens: 2_000 } },
      }),
    ).toEqual({ enabled: true, reserveTokens: 40_000, keepRecentTokens: 12_000 });
  });
});
