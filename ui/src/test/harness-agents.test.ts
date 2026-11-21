import { afterEach, describe, expect, it } from "vitest";
import { acpHarnessAgentLike, acpHarnessIdFromSessionKey } from "@/lib/acp-harness";
import { allowedDangerousActions, composerControlsForAgent } from "@/lib/agent-detail-policy";
import { getAgentAvatarFallback } from "@/lib/agentAvatar";
import { harnessAgentControlPolicy, harnessAgentSettingsRows } from "@/lib/harness-agent-features";
import {
  type AgentHarness,
  harnessOfAgent,
  newChatSessionKey,
  readAgentHarness,
  rememberHarnessAgents,
} from "@/lib/harness-agents";

/**
 * Harness agents in the UI (plan `harness-agents`): the roster says which
 * agents run on a harness, a chat keyed by such an agent speaks as the agent,
 * its picture falls back to its harness's logo by harness, never by id, and
 * its page follows the feature table.
 */

const CLAUDE_HARNESS: AgentHarness = {
  id: "claude",
  machine: null,
  account: "arc",
  reach: "folder",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
};

afterEach(() => {
  rememberHarnessAgents([]);
});

describe("the roster's harness block", () => {
  it("is read as sent, and anything this build cannot read is no harness", () => {
    expect(readAgentHarness({ ...CLAUDE_HARNESS, models: ["anthropic/opus", 7], mcpServers: ["github"] })).toEqual({
      ...CLAUDE_HARNESS,
      models: ["anthropic/opus"],
      mcpServers: ["github"],
    });
    expect(readAgentHarness(undefined)).toBeUndefined();
    expect(readAgentHarness({ ...CLAUDE_HARNESS, reach: "everywhere" })).toBeUndefined();
    expect(readAgentHarness({ ...CLAUDE_HARNESS, id: "" })).toBeUndefined();
  });
});

describe("a harness agent's chats", () => {
  it("run on the harness the roster names, and speak as the agent", () => {
    rememberHarnessAgents([{ id: "robin", harness: CLAUDE_HARNESS }, { id: "scout" }]);
    expect(harnessOfAgent("Robin")).toBe("claude");
    expect(acpHarnessIdFromSessionKey("agent:robin:acp:4f1c")).toBe("claude");
    expect(acpHarnessAgentLike("agent:robin:acp:4f1c")).toBeUndefined();
    // A chat from before harness agents is keyed by the harness itself, as before.
    expect(acpHarnessIdFromSessionKey("agent:kimi:acp:4f1c")).toBe("kimi");
    expect(acpHarnessAgentLike("agent:kimi:acp:4f1c")).toEqual({ id: "kimi", name: "Kimi Code" });
    expect(acpHarnessIdFromSessionKey("agent:robin:aa:4f1c")).toBeNull();
  });

  it("are new harness chats for a harness agent, and ordinary chats for any other", () => {
    rememberHarnessAgents([{ id: "robin", harness: CLAUDE_HARNESS }]);
    expect(newChatSessionKey("robin")).toMatch(/^agent:robin:acp:[0-9a-f-]{36}$/);
    expect(newChatSessionKey("scout")).toMatch(/^agent:scout:aa:[0-9a-f-]{36}$/);
  });
});

describe("a harness agent's picture", () => {
  it("falls back to its harness's logo by its harness, whatever its id", () => {
    expect(getAgentAvatarFallback({ id: "robin", harness: { id: "codex" } })).toBe("/chatgpt-logo.png");
    rememberHarnessAgents([{ id: "quill", harness: CLAUDE_HARNESS }]);
    expect(getAgentAvatarFallback({ id: "quill" })).toBe("/claude-logo.png");
    // An ordinary agent gets its generated face.
    expect(getAgentAvatarFallback({ id: "scout" })).not.toMatch(/logo/);
  });
});

describe("a harness agent's page", () => {
  it("hides Skills and Advanced, keeps Memory alone under Settings, and says why", () => {
    const policy = harnessAgentControlPolicy({ executionKind: "acp", harness: CLAUDE_HARNESS }, "Robin");
    expect(policy?.hiddenTabs).toEqual(["Skills", "Advanced"]);
    expect(policy?.settingsSections).toEqual(["memory"]);
    expect(policy?.reason).toContain("Robin runs on Claude Code");
    expect(policy?.reason).toContain("come later");
  });

  it("is an ordinary page for any other agent, and for a row the roster did not mark acp", () => {
    expect(harnessAgentControlPolicy({ executionKind: "embedded" }, "Scout")).toBeNull();
    expect(harnessAgentControlPolicy({ harness: CLAUDE_HARNESS }, "Robin")).toBeNull();
  });

  it("lists its harness settings in words", () => {
    const rows = Object.fromEntries(
      harnessAgentSettingsRows({ ...CLAUDE_HARNESS, account: "own", mcpServers: ["github"] }).map((row) => [
        row.label,
        row.value,
      ]),
    );
    expect(rows).toMatchObject({
      Harness: "Claude Code",
      Machine: "This installation",
      Account: "Its own login",
      Reach: "Its home and extra folders",
      "MCP servers": "Arc's, github",
    });
  });

  it("shows where its sessions start: its home here, or its own folder on the paired computer", () => {
    const home = (harness: AgentHarness) =>
      harnessAgentSettingsRows(harness).find((row) => row.label === "Home")?.value;
    expect(home({ ...CLAUDE_HARNESS, home: "/data/workspaces/claude" })).toBe("/data/workspaces/claude");
    expect(home({ ...CLAUDE_HARNESS, machine: "runner-host" })).toBe("Its own folder on runner-host");
    expect(readAgentHarness({ ...CLAUDE_HARNESS, home: "/data/workspaces/claude" })?.home).toBe("/data/workspaces/claude");
    expect(readAgentHarness({ ...CLAUDE_HARNESS, home: 7 })).not.toHaveProperty("home");
  });

  it("offers attachments and voice notes in its chats, and no spoken replies or calls, which need Arc's voice", () => {
    expect(composerControlsForAgent({ id: "robin", executionKind: "acp" })).toEqual({
      attachments: true,
      voiceMessage: true,
      speakBack: false,
      voiceCall: false,
    });
  });

  it("offers no Delete for Arc's own harness agents, and does for one somebody made", () => {
    expect(allowedDangerousActions({ id: "claude", harness: CLAUDE_HARNESS })).toMatchObject({ delete: false });
    expect(allowedDangerousActions({ id: "robin", harness: CLAUDE_HARNESS })).toEqual({ delete: true, note: null });
  });
});
