import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpIdentityReconcileSummary } from "../acp/control-plane/identity-reconcile-policy.js";
import {
  resetModelFallbackFixture,
  seedConnectedRoutingDefaultChain,
} from "../agents/test-helpers/model-fallback-config-fixture.js";
import type { PlayerOneConfig } from "../config/config.js";

const ensurePlayerOneModelsJsonMock = vi.fn<
  (config: unknown, agentDir: unknown) => Promise<{ agentDir: string; wrote: boolean }>
>(async () => ({ agentDir: "/tmp/agent", wrote: false }));
const resolveModelAsyncMock = vi.fn<
  (
    provider: unknown,
    modelId: unknown,
    agentDir: unknown,
    cfg: unknown,
    options?: unknown,
  ) => Promise<{ model: { id: string; provider: string; api: string } }>
>(async () => ({
  model: {
    id: "gpt-5.4",
    provider: "openai-codex",
    api: "openai-codex-responses",
  },
}));

vi.mock("../agents/agent-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-paths.js")>()),
  resolvePlayerOneCodingAgentDir: () => "/tmp/agent",
}));

vi.mock("../agents/models-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/models-config.js")>()),
  ensurePlayerOneModelsJson: (config: unknown, agentDir: unknown) => ensurePlayerOneModelsJsonMock(config, agentDir),
}));

vi.mock("../agents/pi-embedded-runner/model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/pi-embedded-runner/model.js")>()),
  resolveModelAsync: (provider: unknown, modelId: unknown, agentDir: unknown, cfg: unknown, options?: unknown) =>
    resolveModelAsyncMock(provider, modelId, agentDir, cfg, options),
}));

describe("gateway startup primary model warmup", () => {
  beforeEach(() => {
    ensurePlayerOneModelsJsonMock.mockClear();
    resolveModelAsyncMock.mockClear();
  });

  afterEach(() => {
    resetModelFallbackFixture();
  });

  it("prewarms an explicit configured primary model", async () => {
    const { __testing } = await import("./server-startup.js");
    const cfg = {
      agents: {
        defaults: {
          model: {
            primary: "openai-codex/gpt-5.4",
          },
        },
      },
    } as PlayerOneConfig;
    // Warmup keys off the router, not agents.defaults.model: without an
    // explicitly configured chain in the routing store the route reads as
    // "platform" and warmup is skipped by design.
    seedConnectedRoutingDefaultChain(["openai-codex/gpt-5.4"]);

    await __testing.prewarmConfiguredPrimaryModel({
      cfg,
      log: { warn: vi.fn() },
    });

    expect(ensurePlayerOneModelsJsonMock).toHaveBeenCalledWith(cfg, "/tmp/agent");
    expect(resolveModelAsyncMock).toHaveBeenCalledWith("openai-codex", "gpt-5.4", "/tmp/agent", cfg, {
      retryTransientProviderRuntimeMiss: true,
    });
  });

  it("skips warmup when no explicit primary model is configured", async () => {
    const { __testing } = await import("./server-startup.js");

    await __testing.prewarmConfiguredPrimaryModel({
      cfg: {} as PlayerOneConfig,
      log: { warn: vi.fn() },
    });

    expect(ensurePlayerOneModelsJsonMock).not.toHaveBeenCalled();
    expect(resolveModelAsyncMock).not.toHaveBeenCalled();
  });
});

describe("gateway startup acp identity reconcile line", () => {
  function summary(overrides: Partial<AcpIdentityReconcileSummary> = {}): AcpIdentityReconcileSummary {
    return {
      checked: 0,
      resolved: 0,
      failed: 0,
      unresolved: 0,
      abandoned: 0,
      skipped: 0,
      failures: [],
      pendingByAgent: {},
      ...overrides,
    };
  }

  it("warns once with the reasons, the agents and the oldest pending date", async () => {
    const { __testing } = await import("./server-startup.js");
    const warn = vi.fn();
    const info = vi.fn();

    __testing.reportAcpIdentityReconcile({
      log: { warn, info },
      result: summary({
        checked: 11,
        failed: 11,
        abandoned: 11,
        pendingByAgent: { claude: 8, codex: 3 },
        oldestPendingAt: Date.UTC(2026, 5, 30, 12, 0, 0),
        failures: [
          {
            reason: "backend_unavailable",
            count: 11,
            sessionKeys: ["agent:claude:acp:a1", "agent:claude:acp:a2", "agent:codex:acp:c1"],
          },
        ],
      }),
    });

    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(
      "acp startup identity reconcile (renderer=v1): checked=11 resolved=0 failed=11 unresolved=0 abandoned=11 skipped=0; " +
        "pending by agent: claude=8 codex=3; oldest pending 2026-06-30; " +
        "reasons: backend_unavailable=11 (agent:claude:acp:a1, agent:claude:acp:a2, agent:codex:acp:c1, +8 more)",
    );
  });

  it("drops to info once the sweep is only skipping identities it gave up on", async () => {
    const { __testing } = await import("./server-startup.js");
    const warn = vi.fn();
    const info = vi.fn();

    __testing.reportAcpIdentityReconcile({
      log: { warn, info },
      result: summary({ checked: 11, skipped: 11, pendingByAgent: { claude: 8, codex: 3 } }),
    });

    expect(warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[0]).toContain("checked=11 resolved=0 failed=0 unresolved=0 abandoned=0 skipped=11");
    expect(info.mock.calls[0]?.[0]).toContain("pending by agent: claude=8 codex=3");
  });

  it("falls back to warn when the logger has no info channel", async () => {
    const { __testing } = await import("./server-startup.js");
    const warn = vi.fn();

    __testing.reportAcpIdentityReconcile({
      log: { warn },
      result: summary({ checked: 1, skipped: 1 }),
    });

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("says nothing when there is no pending identity and no scan failure", async () => {
    const { __testing } = await import("./server-startup.js");
    const warn = vi.fn();
    const info = vi.fn();

    __testing.reportAcpIdentityReconcile({ log: { warn, info }, result: summary() });

    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("still reports a scan failure that examined nothing", async () => {
    const { __testing } = await import("./server-startup.js");
    const warn = vi.fn();

    __testing.reportAcpIdentityReconcile({
      log: { warn },
      result: summary({ failed: 1, failures: [{ reason: "runtime_error", count: 1, sessionKeys: [] }] }),
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("reasons: runtime_error=1");
  });
});
