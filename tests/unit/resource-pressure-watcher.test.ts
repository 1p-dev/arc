import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  askOperator: vi.fn(),
  cancelOperatorRequest: vi.fn(),
  notifyOpenChat: vi.fn(),
  createPluginBackend: vi.fn(),
  createLoopbackBackend: vi.fn(),
  shouldFallback: vi.fn(),
}));

// The watcher is gateway code now and binds these from the registry directly,
// so a double aimed at the operator-channel seam is inert against it -- the
// real open-chat notifier ran and refused an unregistered agent id.
vi.mock("../../easyclaw/src/channels/operator/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/channels/operator/registry.js")>()),
  askOperator: mocks.askOperator,
  cancelOperatorRequest: mocks.cancelOperatorRequest,
  notifyOpenChat: mocks.notifyOpenChat,
}));

vi.mock("../../easyclaw/src/gateway/loopback/subagent-backend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/gateway/loopback/subagent-backend.js")>()),
  createPluginSubagentBackend: mocks.createPluginBackend,
  createLoopbackGatewaySubagentBackend: mocks.createLoopbackBackend,
  shouldFallbackToLoopbackSubagent: mocks.shouldFallback,
}));

vi.mock("../../easyclaw/src/jobs/resource/disk-safeguard-orchestration.js", () => ({
  startDiskSafeguardOrchestrationHandler: vi.fn(),
}));

import {
  diskRecoveryPrompt,
  handleAlert,
  handleDiskAlert,
} from "../../easyclaw/src/jobs/resource/pressure-watcher.js";

const api = {
  config: {
    agents: {
      default: "owner",
      list: [{ id: "owner" }, { id: "main" }],
    },
  },
  logger: {
    warn: vi.fn(),
  },
} as never;

function snapshot() {
  return {
    v: 1 as const,
    atMs: 123_456,
    state: "critical" as const,
    sampleIntervalMs: 2_000,
    cgroupMode: "v2",
    memory: {
      currentBytes: 900,
      workingSetBytes: 850,
      limitBytes: 1_000,
      fraction: 0.85,
    },
    cpu: { percent: 10, throttledPercent: 0, cpuLimit: 2 },
    activity: { activeTasks: 1, queuedTasks: 0 },
    topProcesses: [{ pid: 1, ppid: null, name: "gateway", rssBytes: 850 }],
    projectedMsToLimit: null,
    disk: {
      state: "critical" as const,
      atMs: 123_456,
      fraction: 0.99,
      mounts: [
        {
          path: "/data/state",
          label: "state",
          totalBytes: 10_000,
          freeBytes: 100,
          fraction: 0.99,
        },
      ],
      attribution: [
        { label: "media cache", path: "/data/state/media", bytes: 5_000, truncated: false },
      ],
      selfHelpAtMs: 123_000,
    },
  };
}

function diskEvent(openChatAtCritical: boolean) {
  return {
    action: {
      kind: "open-chat" as const,
      level: "critical" as const,
      tier: "critical" as const,
      episodeId: 1,
    },
    snapshot: snapshot(),
    openChatAtCritical,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.askOperator.mockResolvedValue({ requestId: "request-1" });
  mocks.cancelOperatorRequest.mockResolvedValue(undefined);
  mocks.notifyOpenChat.mockResolvedValue({ requestId: "request-2" });
  mocks.shouldFallback.mockReturnValue(false);
  mocks.createPluginBackend.mockReturnValue({
    run: vi.fn().mockResolvedValue({ runId: "run-1" }),
    close: vi.fn().mockResolvedValue(undefined),
  });
});

describe("disk pressure escalation", () => {
  it.each([true, false])(
    "never starts unattended diagnosis when openChatAtCritical=%s",
    async (openChatAtCritical) => {
      const event = diskEvent(openChatAtCritical);

      await handleDiskAlert(api, event);

      expect(mocks.askOperator).toHaveBeenCalledTimes(1);
      expect(mocks.askOperator.mock.calls[0][0].question).not.toContain("Starting");
      expect(mocks.notifyOpenChat).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "owner",
          buttonLabel: "Free disk space",
          prompt: expect.stringContaining("authorise diagnosis in this chat"),
        }),
      );
      expect(mocks.createPluginBackend).not.toHaveBeenCalled();
      expect(mocks.createLoopbackBackend).not.toHaveBeenCalled();
    },
  );

  it("makes the operator-opened recovery message explicit authorisation", () => {
    const prompt = diskRecoveryPrompt(diskEvent(true));

    expect(prompt).toContain("authorise diagnosis in this chat");
    expect(prompt).toContain("Load `heal-diskspace`");
    expect(prompt).toContain("fresh resource status reading");
  });
});

describe("memory pressure escalation", () => {
  it("keeps the existing unattended guard-chat flow", async () => {
    const backend = {
      run: vi.fn().mockResolvedValue({ runId: "run-1" }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mocks.createPluginBackend.mockReturnValue(backend);

    await handleAlert(api, {
      action: {
        kind: "open-chat",
        level: "critical",
        tier: "critical",
        episodeId: 2,
      },
      snapshot: snapshot(),
      openChatAtCritical: true,
    });

    expect(backend.run).toHaveBeenCalledTimes(1);
    expect(mocks.notifyOpenChat).not.toHaveBeenCalled();
  });
});
