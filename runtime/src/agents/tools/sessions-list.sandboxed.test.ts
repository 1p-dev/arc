import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { sandboxedAccountRef } from "./sandboxed-profile-ids.js";
import { createSessionsListTool } from "./sessions-list-tool.js";

// sessions_list with messageLimit attaches a chat's last messages: a sandboxed reader gets them as sessions_history
// gives them, with no card-only entry and no account name, email or real id from an entry's data.

const SELF = "agent:main:main";
const CHILD = "agent:main:subagent:helper-1";
const EMAIL = "jane.doe@example.com";
// The session's account as stored: an old-style id that holds an email, in both places.
const PROVIDER_ACCOUNT = {
  profileId: "openai-codex:jane.doe@example.com",
  source: "last-turn",
  override: { profileId: "anthropic:jane.doe@example.com", source: "override-user" },
};
const MESSAGES = [
  {
    role: "user",
    content: `Command approval requested: Turn on "Use in Arc" for ${EMAIL}?`,
    playerOneSystem: {
      type: "exec-approval",
      data: { event: "requested", command: `Turn on for ${EMAIL}?`, cardOnly: true },
    },
  },
  {
    role: "user",
    content: "Your pinned Claude account (anthropic:acct-1a2b3c4d5e) is cooling down.",
    playerOneSystem: {
      type: "account-failover",
      data: {
        fromProfileId: "anthropic:acct-1a2b3c4d5e",
        operatorText: `${EMAIL} is cooling down; moved this turn to Work.`,
        fromLabel: EMAIL,
      },
    },
  },
  {
    role: "user",
    content: "Conversation compaction failed.",
    playerOneSystem: {
      type: "compaction",
      data: { state: "failed", reason: `No credentials found for profile "xai:${EMAIL}".`, operationId: "op-1" },
    },
  },
];

function tool(sandboxed: boolean) {
  const call = vi.fn(async (request: { method: string }) =>
    request.method === "sessions.list"
      ? {
          sessions: [{ key: CHILD, kind: "direct", spawnedBy: SELF, providerAccount: PROVIDER_ACCOUNT }],
          path: "(multiple)",
          total: 1,
        }
      : { messages: MESSAGES },
  );
  return createSessionsListTool({
    agentSessionKey: SELF,
    // Visibility is not under test here: the sandbox's own clamp to spawned sessions is set wide.
    config: { agents: { defaults: { sandbox: { sessionToolsVisibility: "all" } } } } as PlayerOneConfig,
    callGateway: call as never,
    readTree: () => ({
      sessionKey: SELF,
      nodes: [{ key: CHILD, parentKey: SELF, depth: 1 }] as never,
      truncated: false,
    }),
    ...(sandboxed ? { sandboxed: true } : {}),
  });
}

function text(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.map((block) => block.text ?? "").join("") ?? JSON.stringify(result);
}

describe("sessions_list's last messages for a sandboxed reader", () => {
  it("drops the card's own entries and keeps no names from entry data", async () => {
    const out = text(await tool(true).execute("l1", { messageLimit: 5 }));
    expect(out).toContain("anthropic:acct-1a2b3c4d5e");
    expect(out).toMatch(/No credentials found for profile \\*"xai:acct-[0-9a-f]{10}/u);
    expect(out).not.toContain("jane");
    expect(out).not.toContain("Command approval requested");
  });

  it("gives an unsandboxed reader the messages as before", async () => {
    const out = text(await tool(false).execute("l2", { messageLimit: 5 }));
    expect(out).toContain("Command approval requested");
    expect(out).toContain(EMAIL);
  });

  it.each([{ full: true }, { messageLimit: 1 }])(
    "names the session's account by its stand-ins in full rows (%j)",
    async (args) => {
      const out = text(await tool(true).execute("l3", args));
      expect(out).not.toContain("jane");
      expect(out).toContain(sandboxedAccountRef("openai-codex:jane.doe@example.com"));
      expect(out).toContain(sandboxedAccountRef("anthropic:jane.doe@example.com"));
    },
  );

  it("gives an unsandboxed reader the session's account as stored", async () => {
    const out = text(await tool(false).execute("l4", { full: true }));
    expect(out).toContain("openai-codex:jane.doe@example.com");
    expect(out).toContain("anthropic:jane.doe@example.com");
  });
});
