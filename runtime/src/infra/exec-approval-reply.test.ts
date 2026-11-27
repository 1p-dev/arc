import { describe, expect, it } from "vitest";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import {
  buildExecApprovalPendingReplyPayload,
  buildExecApprovalUnavailableReplyPayload,
  EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE,
  describeExecApprovalQuestion,
  describeExecApprovalRequestQuestion,
  execApprovalAllowedDecisions,
  getExecApprovalApproverDmNoticeText,
  getExecApprovalReplyMetadata,
  resolveExecApprovalAgentName,
} from "./exec-approval-reply.js";

useAgentCardStoreForTests();

describe("exec approval reply helpers", () => {
  it("returns the approver DM notice text", () => {
    expect(getExecApprovalApproverDmNoticeText()).toBe("Approval required. I sent the allowed approvers DMs.");
  });

  it("returns null for invalid reply metadata payloads", () => {
    for (const payload of [
      {},
      { channelData: null },
      { channelData: [] },
      { channelData: { execApproval: null } },
      { channelData: { execApproval: [] } },
      { channelData: { execApproval: { approvalId: "req-1", approvalSlug: "  " } } },
      { channelData: { execApproval: { approvalId: "  ", approvalSlug: "slug-1" } } },
    ] as unknown[]) {
      expect(getExecApprovalReplyMetadata(payload as ReplyPayload)).toBeNull();
    }
  });

  it("normalizes reply metadata and filters invalid decisions", () => {
    expect(
      getExecApprovalReplyMetadata({
        channelData: {
          execApproval: {
            approvalId: " req-1 ",
            approvalSlug: " slug-1 ",
            allowedDecisions: ["allow-once", "bad", "deny", "allow-always", 3],
          },
        },
      }),
    ).toEqual({
      approvalId: "req-1",
      approvalSlug: "slug-1",
      allowedDecisions: ["allow-once", "deny", "allow-always"],
    });
  });

  it("asks the card's question, shows the command, and says how to answer without buttons", () => {
    const payload = buildExecApprovalPendingReplyPayload({
      warningText: "  Heads up.  ",
      approvalId: "req-1",
      approvalSlug: "slug-1",
      command: "python3 scripts/report.py",
      cwd: "/tmp/work",
      host: "gateway",
      nodeId: "node-1",
      expiresAtMs: 2500,
      nowMs: 1000,
      question: "Can Nova use Python?",
    });

    expect(payload.channelData).toEqual({
      execApproval: {
        approvalId: "req-1",
        approvalSlug: "slug-1",
        allowedDecisions: ["allow-once", "allow-always", "deny"],
      },
    });
    expect(payload.text).toBe(
      [
        "Heads up.",
        "Can Nova use Python?",
        "```sh\npython3 scripts/report.py\n```",
        "Or reply /approve slug-1 once, always or no.",
      ].join("\n\n"),
    );
    // Quiet, like the card: no host, working directory, countdown or id block.
    expect(payload.text).not.toContain("Expires in");
    expect(payload.text).not.toContain("CWD");
  });

  it("offers Once and No only when Always is not among the answers", () => {
    const payload = buildExecApprovalPendingReplyPayload({
      approvalId: "req-4",
      approvalSlug: "slug-4",
      approvalCommandId: "req-4",
      command: "rm -rf build/",
      host: "gateway",
      question: "Can Nova delete build/?",
      allowedDecisions: ["allow-once", "deny"],
    });

    expect(payload.text).toContain("Or reply /approve req-4 once or no.");
    expect(payload.channelData?.execApproval).toEqual(
      expect.objectContaining({ allowedDecisions: ["allow-once", "deny"] }),
    );
  });

  it("uses a longer fence for commands containing triple backticks", () => {
    const payload = buildExecApprovalPendingReplyPayload({
      approvalId: "req-2",
      approvalSlug: "slug-2",
      approvalCommandId: " req-cmd-2 ",
      command: "echo ```danger```",
      host: "sandbox",
    });

    expect(payload.text).toContain("Can this agent run this command?");
    expect(payload.text).toContain("````sh\necho ```danger```\n````");
    expect(payload.text).toContain("/approve req-cmd-2 once, always or no");
  });

  it("builds unavailable payloads for approver DMs and each fallback reason", () => {
    expect(
      buildExecApprovalUnavailableReplyPayload({
        warningText: "  Careful.  ",
        reason: "no-approval-route",
        sentApproverDms: true,
      }),
    ).toEqual({
      text: "Careful.\n\nApproval required. I sent the allowed approvers DMs.",
    });

    // Whatever the reason, the chat reads one line with no words, pointing to
    // Arc: never an English sentence, never "enable Telegram approvals"
    // (agents never change permissions; mai, 2026-09-27).
    for (const reason of [
      "initiating-platform-disabled",
      "initiating-platform-unsupported",
      "no-approval-route",
    ] as const) {
      const text = buildExecApprovalUnavailableReplyPayload({
        warningText: "Warning: strict inline-eval mode requires explicit approval.",
        reason,
        channelLabel: "Slack",
      }).text;
      expect(text, reason).toBe(EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE);
    }
    expect(EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE.replace("Arc", "")).not.toMatch(/[A-Za-z]/);
  });
});

describe("the approval question", () => {
  it("names the program in plain words, each once", () => {
    expect(describeExecApprovalQuestion({ agentName: "Nova", programs: ["python3"] })).toBe("Can Nova use Python?");
    expect(describeExecApprovalQuestion({ agentName: "Nova", programs: ["/usr/bin/python3", "python"] })).toBe(
      "Can Nova use Python?",
    );
    expect(describeExecApprovalQuestion({ agentName: "Nova", programs: ["python3", "rsync"] })).toBe(
      "Can Nova use Python and rsync?",
    );
    expect(describeExecApprovalQuestion({ agentName: "Nova", programs: ["git", "rsync", "ffmpeg", "docker"] })).toBe(
      "Can Nova use git, rsync, FFmpeg and 1 more?",
    );
  });

  it("asks about a recursive forced delete as a delete", () => {
    expect(
      describeExecApprovalQuestion({ agentName: "Nova", recursiveForceDelete: true, deleteTargets: ["build/"] }),
    ).toBe("Can Nova delete build/?");
    expect(describeExecApprovalQuestion({ agentName: "Nova", recursiveForceDelete: true, programs: ["rm"] })).toBe(
      "Can Nova delete these files?",
    );
  });

  it("falls back to the command and to this agent when it knows less", () => {
    expect(describeExecApprovalQuestion({ agentName: "Nova" })).toBe("Can Nova run this command?");
    expect(describeExecApprovalQuestion({ programs: ["curl"] })).toBe("Can this agent use curl?");
  });

  it("reads an older request by the program it resolved to, and the agent by its name", () => {
    // Its card's name, not a stale one left in the registration.
    nameAgentsForTests({ nova: "Nova" });
    const cfg = { agents: { list: [{ id: "nova", name: "nova-agent" }] } } as PlayerOneConfig;
    expect(resolveExecApprovalAgentName(cfg, "nova")).toBe("Nova");
    expect(resolveExecApprovalAgentName(cfg, "helper")).toBe("helper");
    expect(resolveExecApprovalAgentName(cfg, null)).toBeUndefined();
    expect(
      describeExecApprovalRequestQuestion(
        { resolvedPath: "/usr/local/bin/node" },
        resolveExecApprovalAgentName(cfg, "nova"),
      ),
    ).toBe("Can Nova use Node.js?");
  });

  // Arc lead's ruling, 27 Nov 2026: a take-on card asks about the work, the
  // same on Telegram, the operator chat and the web card.
  it("asks a take-on card about the work, whatever programs it names", () => {
    expect(describeExecApprovalQuestion({ agentName: "Mai", openCommand: true })).toBe("Can Mai take on this work?");
    expect(describeExecApprovalQuestion({ openCommand: true })).toBe("Can this agent take on this work?");
    expect(describeExecApprovalQuestion({ agentName: "Mai", openCommand: true, programs: ["python3"] })).toBe(
      "Can Mai take on this work?",
    );
    expect(describeExecApprovalRequestQuestion({ openCommand: true, alwaysAllowPersists: false }, "Mai")).toBe(
      "Can Mai take on this work?",
    );
    expect(describeExecApprovalRequestQuestion({ openCommand: false }, "Mai")).toBe("Can Mai run this command?");
    // Its answers are Once and No: the card keeps nothing.
    const takeOn = { security: "allowlist", alwaysAllowPersists: false, openCommand: true };
    expect(execApprovalAllowedDecisions(takeOn)).toEqual(["allow-once", "deny"]);
  });

  it("offers Always only where it would be kept", () => {
    expect(execApprovalAllowedDecisions({ security: "allowlist" })).toEqual(["allow-once", "allow-always", "deny"]);
    // A confirmed recursive forced delete offers Always like any other command (2026-10-20).
    expect(execApprovalAllowedDecisions({ recursiveForceDelete: true })).toEqual([
      "allow-once",
      "allow-always",
      "deny",
    ]);
    expect(execApprovalAllowedDecisions({ alwaysAllowPersists: false })).toEqual(["allow-once", "deny"]);
    expect(execApprovalAllowedDecisions({ security: "full" })).toEqual(["allow-once", "deny"]);
  });
});
