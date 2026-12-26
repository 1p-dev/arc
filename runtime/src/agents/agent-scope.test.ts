import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelRoutingConfig } from "../config/types.model-routing.js";
import {
  hasConfiguredModelFallbacks,
  isRegisteredAgentId,
  listAgentIds,
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentEffectiveModelPrimary,
  resolveDefaultAgentId,
  resolveAgentExplicitModelPrimary,
  resolveFallbackAgentId,
  resolveAgentModelFallbacksOverride,
  resolveAgentModelPrimary,
  resolveRunModelFallbacksOverride,
  resolveAgentWorkspaceDir,
  resolveAgentIdByWorkspacePath,
  resolveAgentIdsByWorkspacePath,
} from "./agent-scope.js";
import { setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { flushRouterCaches } from "./routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./routing/store.js";

/** Point the Model Router at a throwaway routing.db seeded with `table`. */
function seedRoutingStore(table: ModelRoutingConfig): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-scope-routing-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  flushRouterCaches();
  writeRoutingTable(table);
}

/**
 * `cfg` with an auth profile for each of `providers`: real connection state, so
 * the router keeps those providers' chain rows (it keeps only connected ones).
 */
function withConnected(cfg: PlayerOneConfig, ...providers: string[]): PlayerOneConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-scope-providers-"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  for (const provider of providers) {
    upsertProvider({ id: provider, type: provider, enabled: true, discovery: false }, "operator");
  }
  flushRouterCaches();
  return cfg;
}

afterEach(() => {
  vi.unstubAllEnvs();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
});

type RunFallbackParams = Parameters<typeof resolveRunModelFallbacksOverride>[0];

describe("resolveAgentConfig", () => {
  it("does not let malformed or noncanonical legacy ids establish agents", () => {
    const cfg = {
      agents: { list: [{ id: "Scout" }, { id: "sc out" }, { id: "researcher" }] },
    } as PlayerOneConfig;

    expect(listAgentIds(cfg)).toEqual(["researcher"]);
    expect(resolveDefaultAgentId(cfg)).toBe("researcher");
    expect(resolveAgentConfig(cfg, "scout")).toBeUndefined();
    expect(isRegisteredAgentId(cfg, "scout")).toBe(false);
    expect(isRegisteredAgentId(cfg, "sc-out")).toBe(false);
  });

  it("keeps bootstrap main only for an absent or originally empty roster", () => {
    expect(listAgentIds({})).toEqual(["main"]);
    expect(listAgentIds({ agents: { list: [] } })).toEqual(["main"]);

    const malformed = {
      agents: { list: [{ id: "Scout" }, { id: "sc out" }] },
    } as PlayerOneConfig;
    expect(listAgentIds(malformed)).toEqual([]);
    expect(isRegisteredAgentId(malformed, "main")).toBe(false);
  });

  it("should return undefined when no agents config exists", () => {
    const cfg: PlayerOneConfig = {};
    const result = resolveAgentConfig(cfg, "main");
    expect(result).toBeUndefined();
  });

  it("should return undefined when agent id does not exist", () => {
    const cfg: PlayerOneConfig = {
      agents: {
        list: [{ id: "main", workspace: "~/player-one" }],
      },
    };
    const result = resolveAgentConfig(cfg, "nonexistent");
    expect(result).toBeUndefined();
  });

  it("should return basic agent config", () => {
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          {
            id: "main",
            name: "Main Agent",
            workspace: "~/player-one",
            agentDir: "~/.1p/agents/main",
            model: "anthropic/claude-sonnet-4-6",
          },
        ],
      },
    };
    const result = resolveAgentConfig(cfg, "main");
    expect(result).toEqual({
      workspace: "~/player-one",
      agentDir: "~/.1p/agents/main",
      model: "anthropic/claude-sonnet-4-6",
      identity: undefined,
      groupChat: undefined,
      subagents: undefined,
      sandbox: undefined,
      tools: undefined,
    });
  });

  it("resolves explicit and effective model primary from the routing store", () => {
    const cfg = withConnected({ agents: { list: [{ id: "main" }] } }, "anthropic");

    // Default chain only: effective resolves, explicit (rule-scoped) does not.
    seedRoutingStore({ default: { models: ["anthropic/claude-sonnet-4-6"] } });
    expect(resolveAgentExplicitModelPrimary(cfg, "main")).toBeUndefined();
    expect(resolveAgentEffectiveModelPrimary(cfg, "main")).toBe("anthropic/claude-sonnet-4-6");

    // Empty store: nothing configured -> both undefined (implicit/platform routing).
    seedRoutingStore({});
    expect(resolveAgentExplicitModelPrimary(cfg, "main")).toBeUndefined();
    expect(resolveAgentEffectiveModelPrimary(cfg, "main")).toBeUndefined();
  });

  it("supports per-agent rules with primary+fallback chains", () => {
    const cfg = withConnected({ agents: { list: [{ id: "linus" }] } }, "anthropic", "openai");
    seedRoutingStore({
      rules: [
        {
          id: "agent-linus",
          when: [{ provider: "agent", value: "linus" }],
          use: { models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4"] },
        },
      ],
      default: { models: ["openai/gpt-5.4", "anthropic/claude-sonnet-4-6"] },
    });

    expect(resolveAgentModelPrimary(cfg, "linus")).toBe("anthropic/claude-sonnet-4-6");
    expect(resolveAgentExplicitModelPrimary(cfg, "linus")).toBe("anthropic/claude-sonnet-4-6");
    expect(resolveAgentEffectiveModelPrimary(cfg, "linus")).toBe("anthropic/claude-sonnet-4-6");
    expect(resolveAgentModelFallbacksOverride(cfg, "linus")).toEqual(["openai/gpt-5.4"]);

    // No rule for this agent: falls through to the default chain, so there is
    // no agent-scoped fallbacks override.
    expect(resolveAgentModelFallbacksOverride(cfg, "other")).toBeUndefined();
    expect(resolveAgentEffectiveModelPrimary(cfg, "other")).toBe("openai/gpt-5.4");

    // Single-model rule: primary only, no fallbacks for that agent.
    seedRoutingStore({
      rules: [
        {
          id: "agent-linus",
          when: [{ provider: "agent", value: "linus" }],
          use: { models: ["anthropic/claude-sonnet-4-6"] },
        },
      ],
    });
    expect(resolveAgentModelFallbacksOverride(cfg, "linus")).toEqual([]);
  });

  it("resolves fallback agent id from explicit agent id first", () => {
    expect(
      resolveFallbackAgentId({
        agentId: "Support",
        sessionKey: "agent:main:session",
      }),
    ).toBe("support");
  });

  it("resolves fallback agent id from session key when explicit id is missing", () => {
    expect(
      resolveFallbackAgentId({
        sessionKey: "agent:worker:session",
      }),
    ).toBe("worker");
  });

  it("resolves run fallback overrides via shared helper", () => {
    const cfg = withConnected({ agents: { list: [{ id: "support" }] } }, "anthropic", "openai");
    seedRoutingStore({
      rules: [
        {
          id: "agent-support",
          when: [{ provider: "agent", value: "support" }],
          use: { models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4"] },
        },
      ],
      default: { models: ["anthropic/claude-sonnet-4-6"] },
    });

    expect(
      resolveRunModelFallbacksOverride({
        cfg,
        agentId: "support",
        sessionKey: "agent:main:session",
      }),
    ).toEqual(["openai/gpt-5.4"]);
    // Agent id derived from the session key when not passed explicitly.
    expect(
      resolveRunModelFallbacksOverride({
        cfg,
        agentId: undefined,
        sessionKey: "agent:support:session",
      }),
    ).toEqual(["openai/gpt-5.4"]);
  });

  it("resolves a task=job rule's fallbacks for a job-worker key (derives taskKind from the key)", () => {
    const cfg = withConnected({ agents: { list: [{ id: "general" }] } }, "anthropic", "openai-codex");
    seedRoutingStore({
      rules: [
        {
          id: "smart-jobs",
          when: [{ provider: "task", value: "job" }],
          use: {
            models: ["anthropic/claude-opus-4-8", "anthropic/claude-sonnet-4-6", "openai-codex/gpt-5.5"],
          },
        },
      ],
      // Single-model default with NO fallback -- what a job worker fell onto before.
      default: { models: ["anthropic/claude-opus-4-8"] },
    });

    // A job worker's key (agent:<id>:subagent:job-<jobId>-<runId>-<uuid>) derives
    // taskKind="job", so the fallback check must resolve the task=job rule's chain.
    // Before the fix this resolved against an incomplete context (no taskKind), hit
    // the no-fallback default, and reported [] -- so a transient overload surfaced
    // instead of failing over.
    const workerKey =
      "agent:general:subagent:job-6a7043f5-8980-4b36-a0a2-4ac49fc2ac21-" +
      "831399df-0b8f-4c00-aa49-ed0dadbfc0b8-f1ed31b2-8157-4abd-823f-8e03d6b161c5";
    expect(resolveRunModelFallbacksOverride({ cfg, agentId: "general", sessionKey: workerKey })).toEqual([
      "anthropic/claude-sonnet-4-6",
      "openai-codex/gpt-5.5",
    ]);

    // A bare-uuid subagent key derives taskKind="run" -> misses the rule -> the
    // no-fallback default -> no fallbacks (generic spawns stay correct).
    expect(
      resolveRunModelFallbacksOverride({
        cfg,
        agentId: "general",
        sessionKey: "agent:general:subagent:f1ed31b2-8157-4abd-823f-8e03d6b161c5",
      }),
    ).toEqual([]);
  });

  it("reads a rule for a channel, also one with a project or a pool beside it, by what no session key says", () => {
    const cfg = withConnected({ agents: { list: [{ id: "main" }] } }, "openai", "google-antigravity");
    const first = "openai/gpt-6";
    const next = "google-antigravity/gemini-4-carbon";
    const fallbacks = (when: Array<{ provider: string; value: string }>, params: Partial<RunFallbackParams> = {}) => {
      seedRoutingStore({
        default: { models: [first, "openai/gpt-5.5"] },
        rules: [{ id: "telegram", when, use: { models: [first, next] } }],
      });
      return resolveRunModelFallbacksOverride({
        cfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:direct:7",
        ...params,
      });
    };
    const channel = { provider: "channel", value: "telegram" };
    const routedAs = { messageChannel: "telegram", surface: "messaging", projectId: "shop" };

    expect(fallbacks([channel])).toEqual(["openai/gpt-5.5"]);
    expect(fallbacks([channel], { routedAs })).toEqual([next]);
    expect(fallbacks([channel, { provider: "project", value: "shop" }], { routedAs })).toEqual([next]);
    expect(
      fallbacks([channel, { provider: "pool", value: "default" }], {
        routedAs,
        resolvedPool: { poolId: "default", source: "session_explicit" },
      }),
    ).toEqual([next]);
    // A pool the chat doesn't carry itself is none the rule was written for.
    expect(
      fallbacks([channel, { provider: "pool", value: "default" }], {
        routedAs,
        resolvedPool: { poolId: "default", source: "agent" },
      }),
    ).toEqual(["openai/gpt-5.5"]);
  });

  it("follows the rule Auto chose the run's pin from, not another rule that matches the chat", () => {
    const cfg = withConnected({ agents: { list: [{ id: "main" }] } }, "openai", "google-antigravity");
    const when = [{ provider: "agent", value: "main" }];
    const [first, own, others] = ["openai/gpt-6", "google-antigravity/gemini-4-carbon", "openai/gpt-5.5"];
    seedRoutingStore({
      rules: [
        { id: "earlier", when, use: { models: [first, others] } },
        { id: "chosen-from", when, use: { auto: true, models: [own, first] } },
      ],
    });
    const fallbacks = (ruleId?: string) =>
      resolveRunModelFallbacksOverride({
        cfg,
        agentId: "main",
        sessionKey: "agent:main:main",
        provider: "openai",
        model: "gpt-6",
        pickedByAuto: { via: "auto", ...(ruleId ? { ruleId } : {}) },
      });
    // The rule's first model too, which the pin is not.
    expect(fallbacks("chosen-from")).toEqual([own, first]);
    expect(fallbacks()).toEqual([others]);
    expect(fallbacks("deleted")).toEqual([others]);
  });

  it("prepends route.primary@primaryProfileId ahead of fallbacks when a session pin overrides the route primary", () => {
    const cfg = withConnected({ agents: { list: [{ id: "arc-manager" }] } }, "google-antigravity", "openai");
    seedRoutingStore({
      rules: [
        {
          id: "agent-arc-manager",
          when: [{ provider: "agent", value: "arc-manager" }],
          use: {
            models: [
              "google-antigravity/gemini-4-neon-xhigh@google-antigravity:a8[high]",
              "google-antigravity/gemini-4-neon-xhigh@google-antigravity:a2[high]",
              "google-antigravity/gemini-4-carbon@google-antigravity:a8[high]",
            ],
          },
        },
      ],
    });

    // Session pin overrides route.primary -> route primary WITH @a8 MUST be prepended ahead of @a2.
    expect(
      resolveRunModelFallbacksOverride({
        cfg,
        agentId: "arc-manager",
        sessionKey: "agent:arc-manager:session",
        provider: "google-antigravity",
        model: "claude-opus-5-5",
      }),
    ).toEqual([
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:a8",
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:a2",
      "google-antigravity/gemini-4-carbon@google-antigravity:a8",
    ]);

    // Unpinned turn running the route's own primary+profile keeps route.fallbacks unchanged.
    expect(
      resolveRunModelFallbacksOverride({
        cfg,
        agentId: "arc-manager",
        sessionKey: "agent:arc-manager:session",
        provider: "google-antigravity",
        model: "gemini-4-neon-xhigh",
        primaryAllowedProfileIds: ["google-antigravity:a8"],
      }),
    ).toEqual([
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:a2",
      "google-antigravity/gemini-4-carbon@google-antigravity:a8",
    ]);

    // Single-model route (`fallbacks: []`) stays fail-closed even when a session pin overrides primary.
    seedRoutingStore({
      default: { models: ["openai/gpt-4.1-mini"] },
    });
    expect(
      resolveRunModelFallbacksOverride({
        cfg,
        agentId: "arc-manager",
        sessionKey: "agent:arc-manager:session",
        provider: "claude-cli",
        model: "opus",
      }),
    ).toEqual([]);

    // Plain multi-model route without a `@profileId` sibling keeps `route.fallbacks` unchanged.
    seedRoutingStore({
      default: { models: ["openai/gpt-4.1-mini", "openai/gpt-5.2"] },
    });
    expect(
      resolveRunModelFallbacksOverride({
        cfg,
        agentId: "arc-manager",
        sessionKey: "agent:arc-manager:session",
        provider: "anthropic",
        model: "claude-opus-5-5",
      }),
    ).toEqual(["openai/gpt-5.2"]);
  });

  it("computes whether any model fallbacks are configured via shared helper", () => {
    const cfg = withConnected({ agents: { list: [{ id: "main" }, { id: "support" }] } }, "anthropic", "openai");

    seedRoutingStore({
      rules: [
        {
          id: "agent-support",
          when: [{ provider: "agent", value: "support" }],
          use: { models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4"] },
        },
      ],
      default: { models: ["anthropic/claude-sonnet-4-6"] },
    });
    expect(
      hasConfiguredModelFallbacks({
        cfg,
        agentId: "support",
        sessionKey: "agent:support:session",
      }),
    ).toBe(true);
    // Default chain has a single model: no fallbacks for unscoped agents.
    expect(
      hasConfiguredModelFallbacks({
        cfg,
        agentId: "main",
        sessionKey: "agent:main:session",
      }),
    ).toBe(false);
  });

  it("should return agent-specific sandbox config", () => {
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          {
            id: "work",
            workspace: "~/player-one-work",
            sandbox: {
              mode: "all",
              scope: "agent",
              perSession: false,
              workspaceAccess: "ro",
              workspaceRoot: "~/sandboxes",
            },
          },
        ],
      },
    };
    const result = resolveAgentConfig(cfg, "work");
    expect(result?.sandbox).toEqual({
      mode: "all",
      scope: "agent",
      perSession: false,
      workspaceAccess: "ro",
      workspaceRoot: "~/sandboxes",
    });
  });

  it("should return agent-specific tools config", () => {
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          {
            id: "restricted",
            workspace: "~/player-one-restricted",
            tools: {
              allow: ["read"],
              deny: ["exec", "write", "edit"],
              elevated: {
                enabled: false,
                allowFrom: { whatsapp: ["+15555550123"] },
              },
            },
          },
        ],
      },
    };
    const result = resolveAgentConfig(cfg, "restricted");
    expect(result?.tools).toEqual({
      allow: ["read"],
      deny: ["exec", "write", "edit"],
      elevated: {
        enabled: false,
        allowFrom: { whatsapp: ["+15555550123"] },
      },
    });
  });

  it("should return both sandbox and tools config", () => {
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          {
            id: "family",
            workspace: "~/player-one-family",
            sandbox: {
              mode: "all",
              scope: "agent",
            },
            tools: {
              allow: ["read"],
              deny: ["exec"],
            },
          },
        ],
      },
    };
    const result = resolveAgentConfig(cfg, "family");
    expect(result?.sandbox?.mode).toBe("all");
    expect(result?.tools?.allow).toEqual(["read"]);
  });

  it("should normalize agent id", () => {
    const cfg: PlayerOneConfig = {
      agents: {
        list: [{ id: "main", workspace: "~/player-one" }],
      },
    };
    // Should normalize to "main" (default)
    const result = resolveAgentConfig(cfg, "");
    expect(result).toBeDefined();
    expect(result?.workspace).toBe("~/player-one");
  });

  it("uses PLAYER_ONE_HOME for default agent workspace", () => {
    const home = path.join(path.sep, "srv", "player-one-home");
    vi.stubEnv("PLAYER_ONE_HOME", home);

    const workspace = resolveAgentWorkspaceDir({} as PlayerOneConfig, "main");
    expect(workspace).toBe(path.join(path.resolve(home), ".1p", "workspace"));
  });

  it("uses PLAYER_ONE_HOME for default agentDir", () => {
    const home = path.join(path.sep, "srv", "player-one-home");
    vi.stubEnv("PLAYER_ONE_HOME", home);
    // Clear state dir so it falls back to PLAYER_ONE_HOME
    vi.stubEnv("PLAYER_ONE_STATE_DIR", "");

    const agentDir = resolveAgentDir({} as PlayerOneConfig, "main");
    expect(agentDir).toBe(path.join(path.resolve(home), ".1p", "agents", "main", "agent"));
  });
});

describe("resolveAgentIdByWorkspacePath", () => {
  it("returns the most specific workspace match for a directory", () => {
    const workspaceRoot = `/tmp/player-one-agent-scope-${Date.now()}-root`;
    const opsWorkspace = `${workspaceRoot}/projects/ops`;
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          { id: "main", workspace: workspaceRoot },
          { id: "ops", workspace: opsWorkspace },
        ],
      },
    };

    expect(resolveAgentIdByWorkspacePath(cfg, `${opsWorkspace}/src`)).toBe("ops");
  });

  it("returns undefined when directory has no matching workspace", () => {
    const workspaceRoot = `/tmp/player-one-agent-scope-${Date.now()}-root`;
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          { id: "main", workspace: workspaceRoot },
          { id: "ops", workspace: `${workspaceRoot}-ops` },
        ],
      },
    };

    expect(resolveAgentIdByWorkspacePath(cfg, `/tmp/player-one-agent-scope-${Date.now()}-unrelated`)).toBeUndefined();
  });

  it("matches workspace paths through symlink aliases", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-agent-scope-"));
    const realWorkspaceRoot = path.join(tempRoot, "real-root");
    const realOpsWorkspace = path.join(realWorkspaceRoot, "projects", "ops");
    const aliasWorkspaceRoot = path.join(tempRoot, "alias-root");
    try {
      fs.mkdirSync(path.join(realOpsWorkspace, "src"), { recursive: true });
      fs.symlinkSync(realWorkspaceRoot, aliasWorkspaceRoot, process.platform === "win32" ? "junction" : "dir");

      const cfg: PlayerOneConfig = {
        agents: {
          list: [
            { id: "main", workspace: realWorkspaceRoot },
            { id: "ops", workspace: realOpsWorkspace },
          ],
        },
      };

      expect(resolveAgentIdByWorkspacePath(cfg, path.join(aliasWorkspaceRoot, "projects", "ops"))).toBe("ops");
      expect(resolveAgentIdByWorkspacePath(cfg, path.join(aliasWorkspaceRoot, "projects", "ops", "src"))).toBe("ops");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("resolveAgentIdsByWorkspacePath", () => {
  it("returns matching workspaces ordered by specificity", () => {
    const workspaceRoot = `/tmp/player-one-agent-scope-${Date.now()}-root`;
    const opsWorkspace = `${workspaceRoot}/projects/ops`;
    const opsDevWorkspace = `${opsWorkspace}/dev`;
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          { id: "main", workspace: workspaceRoot },
          { id: "ops", workspace: opsWorkspace },
          { id: "ops-dev", workspace: opsDevWorkspace },
        ],
      },
    };

    expect(resolveAgentIdsByWorkspacePath(cfg, `${opsDevWorkspace}/pkg`)).toEqual(["ops-dev", "ops", "main"]);
  });
});
