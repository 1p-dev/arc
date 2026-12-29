import { afterEach, describe, expect, it } from "vitest";
import {
  acpCardSubtitle,
  acpHarnessAgentLike,
  acpHarnessAvatarUrl,
  acpHarnessDisplayName,
  acpHarnessIdFromSessionKey,
  isAcpSessionEnded,
} from "@/lib/acp-harness";
import { getAgentAvatarFallback, getAgentAvatarUrl } from "@/lib/agentAvatar";
import { rememberHarnessAgents } from "@/lib/harness-agents";
import type { SessionGroupMemberRow } from "@/monitors/hooks";

const CLAUDE_KEY = "agent:claude:acp:403fecbc-91a3-468c-bc2e-5ca30ac3ac0a";

function member(overrides: Partial<SessionGroupMemberRow>): SessionGroupMemberRow {
  return {
    key: CLAUDE_KEY,
    agentId: "claude",
    childKeys: [],
    role: "child",
    depth: 1,
    ...overrides,
  };
}

describe("acp harness identity mapping", () => {
  it("extracts the harness id from ACP session keys only", () => {
    expect(acpHarnessIdFromSessionKey(CLAUDE_KEY)).toBe("claude");
    expect(acpHarnessIdFromSessionKey("agent:codex:acp:abc")).toBe("codex");
    expect(acpHarnessIdFromSessionKey("agent:main:aa:chat-1")).toBeNull();
    expect(acpHarnessIdFromSessionKey(null)).toBeNull();
  });

  it("maps harness ids to product display names with raw-id fallback", () => {
    expect(acpHarnessDisplayName("claude")).toBe("Claude Code");
    expect(acpHarnessDisplayName("codex")).toBe("Codex");
    // Gemini CLI was removed (15 Dec 2026, D-1215): a stored "gemini" reads as its raw id.
    expect(acpHarnessDisplayName("gemini")).toBe("gemini");
    expect(acpHarnessDisplayName("kimi")).toBe("Kimi Code");
    expect(acpHarnessDisplayName("opencode")).toBe("OpenCode");
    // Pi is no harness any more (22 Nov 2026): a stored "pi" reads as its raw id.
    expect(acpHarnessDisplayName("pi")).toBe("pi");
    expect(acpHarnessDisplayName("copilot")).toBe("GitHub Copilot CLI");
    expect(acpHarnessDisplayName("some-future-harness")).toBe("some-future-harness");
  });

  it("maps harnesses with bundled brand marks and leaves the rest without", () => {
    expect(acpHarnessAvatarUrl("claude")).toBe("/harness-logos/claude.svg");
    expect(acpHarnessAvatarUrl("codex")).toBe("/harness-logos/codex.svg");
    expect(acpHarnessAvatarUrl("gemini")).toBeUndefined();
    expect(acpHarnessAvatarUrl("copilot")).toBe("/harness-logos/copilot.svg");
    expect(acpHarnessAvatarUrl("kimi")).toBe("/provider-logos/kimi.svg");
    expect(acpHarnessAvatarUrl("antigravity")).toBe("/harness-logos/antigravity.svg");
    expect(acpHarnessAvatarUrl("opencode")).toBeUndefined();
  });

  afterEach(() => {
    rememberHarnessAgents([]);
  });

  it("builds an agent-like identity for avatar/name surfaces", () => {
    expect(acpHarnessAgentLike(CLAUDE_KEY)).toEqual({ id: "claude", name: "Claude Code" });
    expect(acpHarnessAgentLike("agent:main:aa:chat-1")).toBeUndefined();
  });

  it("leaves an ordinary roster agent's ACP chat to its own agent identity", () => {
    rememberHarnessAgents([{ id: "scout" }]);
    expect(acpHarnessAgentLike("agent:scout:acp:403fecbc-91a3-468c-bc2e-5ca30ac3ac0a")).toBeUndefined();
    expect(acpHarnessAgentLike(CLAUDE_KEY)).toEqual({ id: "claude", name: "Claude Code" });
  });
});

describe("avatar fallback harness mapping", () => {
  it("uses the bundled brand mark for harness ids", () => {
    expect(getAgentAvatarFallback({ id: "claude" })).toBe("/harness-logos/claude.svg");
    expect(getAgentAvatarFallback({ id: "codex" })).toBe("/harness-logos/codex.svg");
    expect(getAgentAvatarFallback({ id: "kimi" })).toBe("/provider-logos/kimi.svg");
    expect(getAgentAvatarFallback({ id: "antigravity" })).toBe("/harness-logos/antigravity.svg");
  });

  it("keeps the generated fallback for harnesses without a bundled asset", () => {
    expect(getAgentAvatarFallback({ id: "opencode" })).toMatch(/^\/__avatars__\/generated\/opencode\?v=/);
  });

  it("never overrides an uploaded custom avatar", () => {
    expect(
      getAgentAvatarUrl({ id: "claude", identity: { avatarUrl: "https://example.com/me.png" } }),
    ).toBe("https://example.com/me.png");
  });
});

describe("acpCardSubtitle", () => {
  it("prefers the spawn label", () => {
    expect(
      acpCardSubtitle(member({ label: "codex-hello-world", acp: { agent: "claude", mode: "persistent", state: "idle", cwd: "/home/x/projects/shop" } })),
    ).toBe("codex-hello-world");
  });

  it("falls back to the cwd basename, tolerating trailing separators", () => {
    expect(
      acpCardSubtitle(member({ acp: { agent: "claude", mode: "persistent", state: "idle", cwd: "/home/x/projects/shop/" } })),
    ).toBe("shop");
  });

  it("falls back to the short session id when no label or cwd exists", () => {
    expect(acpCardSubtitle(member({}))).toBe("403fecbc");
  });

  it("returns undefined for non-ACP rows so their subtitle behaviour is untouched", () => {
    expect(
      acpCardSubtitle(member({ key: "agent:main:aa:chat-1", label: "worker" })),
    ).toBeUndefined();
  });
});

describe("isAcpSessionEnded", () => {
  const group = (rows: SessionGroupMemberRow[]) => ({
    activeKey: CLAUDE_KEY,
    members: rows,
  });

  it("keeps live persistent sessions typed-into in every state (dead owner is NOT ended)", () => {
    for (const state of ["idle", "running", "error"] as const) {
      expect(
        isAcpSessionEnded({
          sessionKey: CLAUDE_KEY,
          group: group([
            member({ acp: { agent: "claude", mode: "persistent", state } }),
          ]),
        }),
      ).toBe(false);
    }
  });

  it("treats a one-shot as live only while its task runs", () => {
    expect(
      isAcpSessionEnded({
        sessionKey: CLAUDE_KEY,
        group: group([member({ acp: { agent: "claude", mode: "oneshot", state: "running" } })]),
      }),
    ).toBe(false);
    expect(
      isAcpSessionEnded({
        sessionKey: CLAUDE_KEY,
        group: group([member({ acp: { agent: "claude", mode: "oneshot", state: "idle" } })]),
      }),
    ).toBe(true);
    expect(
      isAcpSessionEnded({
        sessionKey: CLAUDE_KEY,
        group: group([member({ acp: { agent: "claude", mode: "oneshot", state: "error" } })]),
      }),
    ).toBe(true);
  });

  it("treats cleared runtime metadata as ended", () => {
    expect(
      isAcpSessionEnded({
        sessionKey: CLAUDE_KEY,
        group: group([member({ acp: undefined })]),
      }),
    ).toBe(true);
  });

  it("fails open to live while group data is missing", () => {
    expect(isAcpSessionEnded({ sessionKey: CLAUDE_KEY, group: null })).toBe(false);
    expect(isAcpSessionEnded({ sessionKey: CLAUDE_KEY, group: group([]) })).toBe(false);
  });

  it("never marks non-ACP sessions ended", () => {
    expect(
      isAcpSessionEnded({
        sessionKey: "agent:main:aa:chat-1",
        group: group([]),
      }),
    ).toBe(false);
  });
});
