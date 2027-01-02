import { beforeEach, describe, expect, it, vi } from "vitest";
import { importFreshModule } from "../../test/helpers/import-fresh.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ResolvedConfiguredAcpBinding } from "./persistent-bindings.types.js";

const managerMocks = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  closeSession: vi.fn(),
  initializeSession: vi.fn(),
  updateSessionRuntimeOptions: vi.fn(),
}));

const approverMocks = vi.hoisted(() => ({
  isChannelOperatorIdentity: vi.fn(),
  isGroupOperatorContext: vi.fn((params: { isGroup?: boolean }) => params.isGroup === true),
}));

const sessionMetaMocks = vi.hoisted(() => ({
  readAcpSessionEntry: vi.fn(),
}));

const resolveMocks = vi.hoisted(() => ({
  resolveConfiguredAcpBindingSpecBySessionKey: vi.fn(),
}));

vi.mock("./control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSession: managerMocks.resolveSession,
    closeSession: managerMocks.closeSession,
    initializeSession: managerMocks.initializeSession,
    updateSessionRuntimeOptions: managerMocks.updateSessionRuntimeOptions,
  }),
}));

vi.mock("../infra/exec-approval-chat-approver.js", () => ({
  isChannelOperatorIdentity: approverMocks.isChannelOperatorIdentity,
  isGroupOperatorContext: approverMocks.isGroupOperatorContext,
}));

vi.mock("./runtime/session-meta.js", () => ({
  readAcpSessionEntry: sessionMetaMocks.readAcpSessionEntry,
}));

vi.mock("./persistent-bindings.resolve.js", () => ({
  resolveConfiguredAcpBindingSpecBySessionKey: resolveMocks.resolveConfiguredAcpBindingSpecBySessionKey,
}));
type BindingTargetsModule = typeof import("../channels/plugins/binding-targets.js");
type LifecycleModule = typeof import("./persistent-bindings.lifecycle.js");
let bindingTargets: BindingTargetsModule;
let lifecycle: LifecycleModule;
let bindingTargetsImportScope = 0;

const baseCfg = {
  session: { mainKey: "main", scope: "per-sender" },
  agents: {
    list: [{ id: "codex" }, { id: "claude" }],
  },
} satisfies PlayerOneConfig;

beforeEach(async () => {
  vi.resetModules();
  bindingTargetsImportScope += 1;
  bindingTargets = await importFreshModule<BindingTargetsModule>(
    import.meta.url,
    `../channels/plugins/binding-targets.js?scope=${bindingTargetsImportScope}`,
  );
  lifecycle = await importFreshModule<LifecycleModule>(
    import.meta.url,
    `./persistent-bindings.lifecycle.js?scope=${bindingTargetsImportScope}`,
  );
  managerMocks.resolveSession.mockReset().mockReturnValue({ kind: "none" });
  managerMocks.closeSession.mockReset().mockResolvedValue({
    runtimeClosed: true,
    metaCleared: false,
  });
  managerMocks.initializeSession.mockReset().mockResolvedValue(undefined);
  managerMocks.updateSessionRuntimeOptions.mockReset().mockResolvedValue(undefined);
  approverMocks.isChannelOperatorIdentity.mockReset().mockReturnValue(false);
  approverMocks.isGroupOperatorContext.mockReset().mockImplementation((params: { isGroup?: boolean }) => {
    return params.isGroup === true;
  });
  sessionMetaMocks.readAcpSessionEntry.mockReset().mockReturnValue(undefined);
  resolveMocks.resolveConfiguredAcpBindingSpecBySessionKey.mockReset().mockReturnValue(null);
});

describe("resetConfiguredBindingTargetInPlace", () => {
  it("does not resolve configured bindings when ACP metadata already exists", async () => {
    const sessionKey = "agent:claude:acp:binding:discord:default:9373ab192b2317f4";
    sessionMetaMocks.readAcpSessionEntry.mockReturnValue({
      acp: {
        agent: "claude",
        mode: "persistent",
        backend: "acpx",
        runtimeOptions: { cwd: "/home/bob/clawd" },
      },
    });
    resolveMocks.resolveConfiguredAcpBindingSpecBySessionKey.mockImplementation(() => {
      throw new Error("configured binding resolution should be skipped");
    });

    const result = await bindingTargets.resetConfiguredBindingTargetInPlace({
      cfg: baseCfg,
      sessionKey,
      reason: "reset",
    });

    expect(result).toEqual({ ok: true });
    expect(resolveMocks.resolveConfiguredAcpBindingSpecBySessionKey).not.toHaveBeenCalled();
    expect(managerMocks.closeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        clearMeta: false,
      }),
    );
    expect(managerMocks.initializeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        agent: "claude",
        backendId: "acpx",
      }),
    );
  });
});

describe("ensureConfiguredAcpBindingReady", () => {
  const configuredBinding: ResolvedConfiguredAcpBinding = {
    spec: {
      channel: "discord",
      accountId: "default",
      conversationId: "12345",
      agentId: "claude",
      mode: "persistent",
      backend: "acpx",
    },
    record: {
      bindingId: "config:acp:discord:default:12345",
      targetSessionKey: "agent:claude:acp:binding:discord:default:9373ab192b2317f4",
      targetKind: "session",
      conversation: {
        channel: "discord",
        accountId: "default",
        conversationId: "12345",
      },
      status: "active",
      boundAt: 0,
    },
  };

  it("skips session ensure for group inbound senders", async () => {
    approverMocks.isChannelOperatorIdentity.mockReturnValue(true);

    const result = await lifecycle.ensureConfiguredAcpBindingReady({
      cfg: baseCfg,
      configuredBinding,
      inboundSender: {
        channel: "discord",
        accountId: "default",
        senderId: "owner-1",
        isGroup: true,
      },
    });

    expect(result).toEqual({ ok: true });
    expect(managerMocks.closeSession).not.toHaveBeenCalled();
    expect(managerMocks.initializeSession).not.toHaveBeenCalled();
  });

  it("skips session ensure for non-owner direct-message senders", async () => {
    approverMocks.isChannelOperatorIdentity.mockReturnValue(false);

    const result = await lifecycle.ensureConfiguredAcpBindingReady({
      cfg: baseCfg,
      configuredBinding,
      inboundSender: {
        channel: "discord",
        accountId: "default",
        senderId: "other-user",
        isGroup: false,
      },
    });

    expect(result).toEqual({ ok: true });
    expect(managerMocks.closeSession).not.toHaveBeenCalled();
    expect(managerMocks.initializeSession).not.toHaveBeenCalled();
  });

  it("ensures the configured session for the owner in a direct message", async () => {
    approverMocks.isChannelOperatorIdentity.mockReturnValue(true);

    const result = await lifecycle.ensureConfiguredAcpBindingReady({
      cfg: baseCfg,
      configuredBinding,
      inboundSender: {
        channel: "discord",
        accountId: "default",
        senderId: "owner-1",
        isGroup: false,
      },
    });

    expect(result).toEqual({ ok: true });
    expect(managerMocks.initializeSession).toHaveBeenCalledTimes(1);
  });

  it("ensures the configured session when inboundSender is omitted", async () => {
    const result = await lifecycle.ensureConfiguredAcpBindingReady({
      cfg: baseCfg,
      configuredBinding,
    });

    expect(result).toEqual({ ok: true });
    expect(managerMocks.initializeSession).toHaveBeenCalledTimes(1);
  });
});
