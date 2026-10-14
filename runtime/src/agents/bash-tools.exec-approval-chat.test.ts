import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { __testing, configureExecApprovalChat } from "../infra/exec-approval-chat.js";
import { resolveExecApprovalInitiatingSurfaceState } from "../infra/exec-approval-surface.js";
import { buildExecApprovalPendingToolResult, QUIET_APPROVAL_PENDING_TEXT } from "./bash-tools.exec-host-shared.js";

// What the exec host tells the chat and the agent once the question can go
// into the operator's own chat (infra/exec-approval-chat.ts). mai, 2026-09-27:
// the chat was told "Exec approval is required, but chat exec approvals are
// not enabled on Telegram", and the agent tried to turn them on itself.

function installChatHost(cfg: PlayerOneConfig = {} as PlayerOneConfig): void {
  configureExecApprovalChat({
    getConfig: () => cfg,
    channelHasButtons: () => true,
    deliver: vi.fn(async () => []),
    editMessage: vi.fn(async () => true),
    resolve: vi.fn(async () => undefined),
    isOperatorSender: () => true,
    warn: vi.fn(),
  });
}

function pendingResult(
  initiatingSurface: ReturnType<typeof resolveExecApprovalInitiatingSurfaceState>,
  unavailableReason: "initiating-platform-disabled" | "initiating-platform-unsupported" | "no-approval-route" | null,
) {
  return buildExecApprovalPendingToolResult({
    host: "gateway",
    command: "rsync -a src/ backup/",
    cwd: "/tmp",
    warningText: "",
    approvalId: "3f9c2a1e-0b7d-4c55-9a1f-2d6e8b4c7a10",
    approvalSlug: "3f9c2a1e",
    expiresAtMs: Date.now() + 60_000,
    initiatingSurface,
    sentApproverDms: false,
    unavailableReason,
    quiet: true,
  });
}

afterEach(() => {
  __testing.reset();
});

describe("an approval raised by the operator's own turn on a channel with buttons", () => {
  it("is asked in that chat, and nothing else is sent there", () => {
    installChatHost();
    const surface = resolveExecApprovalInitiatingSurfaceState({
      channel: "telegram",
      accountId: "default",
      senderIsOwner: true,
      cfg: {} as PlayerOneConfig,
    });
    expect(surface).toMatchObject({ kind: "enabled", chatButtons: true });

    const result = pendingResult(surface, null);
    expect(result.details).toMatchObject({ status: "approval-pending", presentedInChat: true });
    expect(result.content[0]).toMatchObject({ text: QUIET_APPROVAL_PENDING_TEXT });
  });

  it("is not asked in the chat of a sender who is not the operator", () => {
    installChatHost();
    const surface = resolveExecApprovalInitiatingSurfaceState({
      channel: "telegram",
      accountId: "default",
      senderIsOwner: false,
      cfg: {} as PlayerOneConfig,
    });
    expect(surface.kind).not.toBe("enabled");
  });

  it("is not asked there when execApprovals is turned off", () => {
    const cfg = { channels: { telegram: { execApprovals: { enabled: false } } } } as unknown as PlayerOneConfig;
    installChatHost(cfg);
    const surface = resolveExecApprovalInitiatingSurfaceState({
      channel: "telegram",
      accountId: "default",
      senderIsOwner: true,
      cfg,
    });
    expect(surface.kind).not.toBe("enabled");
  });
});

describe("the agent's line when the chat cannot answer", () => {
  it("is the quiet waiting line, never a suggestion to turn approvals on", () => {
    for (const reason of ["initiating-platform-disabled", "initiating-platform-unsupported"] as const) {
      const result = pendingResult({ kind: "disabled", channel: "telegram", channelLabel: "Telegram" }, reason);
      const text = (result.content[0] as { text: string }).text;
      expect(text, reason).toBe(QUIET_APPROVAL_PENDING_TEXT);
    }
    const noRoute = pendingResult(
      { kind: "unsupported", channel: "slack", channelLabel: "Slack" },
      "no-approval-route",
    );
    const text = (noRoute.content[0] as { text: string }).text;
    expect(text).toContain("did not run");
    expect(text).not.toMatch(/enable|not enabled/i);
  });
});
