import { vi } from "vitest";

export function registerGetReplyCommonMocks(): void {
  vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
    resolveAgentDir: vi.fn(() => "/tmp/agent"),
    resolveAgentWorkspaceDir: vi.fn(() => "/tmp/workspace"),
    resolveSessionAgentId: vi.fn(() => "main"),
    resolveAgentSkillsFilter: vi.fn(() => undefined),
  }));
  // The wait for a live-list provider's first list reads the provider store; no test of a reply needs it.
  vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>()),
    waitForProviderList: vi.fn(async () => undefined),
  }));
  vi.mock("../../agents/model-selection.js", () => ({
    resolveModelRefFromString: vi.fn(() => null),
  }));
  vi.mock("../../agents/timeout.js", () => ({
    resolveAgentTimeoutMs: vi.fn(() => 60000),
  }));
  vi.mock("../../agents/workspace.js", () => ({
    DEFAULT_AGENT_WORKSPACE_DIR: "/tmp/workspace",
    ensureAgentWorkspace: vi.fn(async () => ({ dir: "/tmp/workspace" })),
  }));
  vi.mock("../../channels/model-overrides.js", () => ({
    resolveChannelModelOverride: vi.fn(() => undefined),
  }));
  vi.mock("../../config/config.js", () => ({
    loadConfig: vi.fn(() => ({})),
  }));
  vi.mock("../../runtime.js", () => ({
    defaultRuntime: { log: vi.fn() },
  }));
  vi.mock("../command-auth.js", () => ({
    resolveCommandAuthorization: vi.fn(() => ({ isAuthorizedSender: true })),
  }));
  // `resolveDefaultModel` moved out of the `directive-handling.js` barrel into its
  // own module (20cefd52c, DB-backed Model Router); `get-reply.ts` imports it from
  // there directly, so the stub has to sit on the module that actually gets loaded.
  vi.mock("./directive-handling.defaults.js", () => ({
    resolveDefaultModel: vi.fn(() => ({
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      aliasIndex: new Map(),
      // The real answer always carries the route and its context; the channel's Auto ask reads them.
      route: { primary: { provider: "openai", model: "gpt-4o-mini" }, fallbacks: [], source: "default" },
      routingContext: {},
    })),
  }));
  vi.mock("./get-reply-run.js", () => ({
    runPreparedReply: vi.fn(async () => undefined),
  }));
  vi.mock("./inbound-context.js", () => ({
    finalizeInboundContext: vi.fn((ctx: unknown) => ctx),
  }));
  vi.mock("./stage-sandbox-media.js", () => ({
    stageSandboxMedia: vi.fn(async () => undefined),
  }));
  vi.mock("./typing.js", () => ({
    createTypingController: vi.fn(() => ({
      onReplyStart: async () => undefined,
      startTypingLoop: async () => undefined,
      startTypingOnText: async () => undefined,
      refreshTypingTtl: () => undefined,
      isActive: () => false,
      markRunComplete: () => undefined,
      markDispatchIdle: () => undefined,
      cleanup: () => undefined,
    })),
  }));
}
