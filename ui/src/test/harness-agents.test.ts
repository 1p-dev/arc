import { afterEach, describe, expect, it } from "vitest";
import { acpHarnessAgentLike, acpHarnessIdFromSessionKey } from "@/lib/acp-harness";
import { allowedDangerousActions, composerControlsForAgent } from "@/lib/agent-detail-policy";
import { getAgentAvatarFallback, getAgentAvatarUrl, resolveAvatarRef } from "@/lib/agentAvatar";
import { generatedFacePath } from "@/lib/generated-face";
import { harnessAgentControlPolicy } from "@/lib/harness-agent-features";
import { harnessModelLabel } from "@/lib/harness-model-label";
import { HARNESS_ADVANCED_SECTIONS, advancedSubTabFromPath } from "@/pages/agents/agent-advanced-tabs";
import { HARNESS_SETTINGS_SECTIONS, settingsSubTabFromPath, settingsSubTabPath } from "@/pages/agents/agent-settings-tabs";
import {
  type AgentHarness,
  harnessOfAgent,
  isRosterAgent,
  newChatSessionKey,
  readAgentHarness,
  rememberHarnessAgents,
} from "@/lib/harness-agents";

/**
 * Harness agents in the UI (plan `harness-agents`): the roster says which
 * agents run on a harness, a chat keyed by such an agent speaks as the agent,
 * its picture is its own, with no guess from its harness, and its page
 * follows the feature table.
 */

const CLAUDE_HARNESS: AgentHarness = {
  id: "claude",
  displayName: "Claude Code",
  logo: "/harness-logos/claude.svg",
  seeded: false,
  machine: null,
  mayChange: "folder",
  reach: "folder",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
  routingProfile: null,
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
    expect(readAgentHarness({ ...CLAUDE_HARNESS, seeded: true })?.seeded).toBe(true);
    // Its default effort, when it has one; none reads as the harness's own.
    expect(readAgentHarness({ ...CLAUDE_HARNESS, effort: "max" })?.effort).toBe("max");
    expect(readAgentHarness({ ...CLAUDE_HARNESS, effort: null })?.effort).toBeUndefined();
    expect(readAgentHarness({ ...CLAUDE_HARNESS, reach: "everywhere" })).toBeUndefined();
    expect(readAgentHarness({ ...CLAUDE_HARNESS, id: "" })).toBeUndefined();
  });

  // Lane W, 22 Nov 2026: every harness runs through Arc on a routing profile; an older roster's account is not read.
  it("carries its routing profile and its harness's own, and reads an older roster's account as nothing", () => {
    expect(
      readAgentHarness({ ...CLAUDE_HARNESS, routingProfile: "gpt-coding", builtInRoutingProfile: "claude-code" }),
    ).toMatchObject({ routingProfile: "gpt-coding", builtInRoutingProfile: "claude-code" });
    expect(readAgentHarness({ ...CLAUDE_HARNESS, routingProfile: "" })?.routingProfile).toBeNull();
    const older = readAgentHarness({ ...CLAUDE_HARNESS, account: "own" });
    expect(older).toBeDefined();
    expect(older).not.toHaveProperty("account");
  });

  it("carries a harness on its own sign-in, which takes no routing profile, and no such mark for any other", () => {
    expect(readAgentHarness({ ...CLAUDE_HARNESS, id: "antigravity", ownSignIn: true })?.ownSignIn).toBe(true);
    expect(readAgentHarness(CLAUDE_HARNESS)).not.toHaveProperty("ownSignIn");
    expect(readAgentHarness({ ...CLAUDE_HARNESS, ownSignIn: "yes" })).not.toHaveProperty("ownSignIn");
  });

  it("carries what it may change in the runtime's words, and is no harness without one the page knows", () => {
    for (const mayChange of ["nothing", "folder", "anything"] as const) {
      expect(readAgentHarness({ ...CLAUDE_HARNESS, mayChange })?.mayChange).toBe(mayChange);
    }
    for (const mayChange of ["everything", "", undefined, 7, null]) {
      expect(readAgentHarness({ ...CLAUDE_HARNESS, mayChange }), String(mayChange)).toBeUndefined();
    }
  });
});

describe("the roster's harness block names its own harness", () => {
  it("carries the name and mark the runtime's definition gave, so a harness this build never heard of needs no table", () => {
    // A made-up harness, as a newer runtime could send one: the page reads its name and mark off the block.
    const made = readAgentHarness({
      ...CLAUDE_HARNESS,
      id: "futurecode",
      displayName: "Future Code",
      logo: "/harness-logos/futurecode.svg",
    });

    expect(made).toMatchObject({ id: "futurecode", displayName: "Future Code", logo: "/harness-logos/futurecode.svg" });
  });

  it("falls back to the id for a name, and to no mark, when the block gives none", () => {
    const { displayName: _name, logo: _logo, ...bare } = CLAUDE_HARNESS;

    const read = readAgentHarness({ ...bare, id: "oddcode" });

    expect(read).toMatchObject({ id: "oddcode", displayName: "oddcode", seeded: false });
    expect(read).not.toHaveProperty("logo");
  });
});

describe("a harness agent's chats", () => {
  it("run on the harness the roster names, and speak as the agent", () => {
    rememberHarnessAgents([{ id: "robin", harness: CLAUDE_HARNESS }, { id: "scout" }]);
    expect(harnessOfAgent("Robin")).toBe("claude");
    expect(isRosterAgent("Scout")).toBe(true);
    expect(isRosterAgent("kimi")).toBe(false);
    expect(acpHarnessIdFromSessionKey("agent:robin:acp:4f1c")).toBe("claude");
    expect(acpHarnessAgentLike("agent:robin:acp:4f1c")).toBeUndefined();
    // An ordinary agent's :acp: chat speaks as that agent too, never as a raw-id harness badge.
    expect(acpHarnessAgentLike("agent:scout:acp:4f1c")).toBeUndefined();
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
  // Frank, 21 Nov 2026: "it should just be a regular avatar". The runtime gives it one of its own, made from
  // its harness's logo, so the UI guesses none from its harness: it is drawn and falls back as any agent is.
  it("is the one it has, and falls back as any agent's does, never to its harness's logo", () => {
    rememberHarnessAgents([{ id: "quill", harness: CLAUDE_HARNESS }]);
    expect(getAgentAvatarUrl({ id: "quill", identity: { avatarUrl: "/__avatars__/shared/contact-ab12?v=1" } })).toBe(
      "/__avatars__/shared/contact-ab12?v=1",
    );
    expect(getAgentAvatarFallback({ id: "quill" })).toBe(resolveAvatarRef(generatedFacePath("quill")));
  });
});

describe("a harness agent's page", () => {
  it("hides only Skills, since its harness brings its own, and says so in one line", () => {
    const policy = harnessAgentControlPolicy({ executionKind: "acp", harness: CLAUDE_HARNESS });
    expect(policy?.hiddenTabs).toEqual(["Skills"]);
    expect(policy?.note).toBe("Its harness brings its own skills, so it has no Skills tab.");
    expect(policy).not.toHaveProperty("reason");
  });

  it("has Model, Computer and Memory under Settings, opening on Model, and Tools and Dangerous under Advanced", () => {
    expect(HARNESS_SETTINGS_SECTIONS.tabs.map((tab) => tab.label)).toEqual(["Model", "Computer", "Memory"]);
    expect(settingsSubTabFromPath(null, HARNESS_SETTINGS_SECTIONS)).toBe("models");
    // Permissions and Voice are not its sections: a link to one lands on Model.
    expect(settingsSubTabFromPath("permissions", HARNESS_SETTINGS_SECTIONS)).toBe("models");
    expect(settingsSubTabFromPath("voice", HARNESS_SETTINGS_SECTIONS)).toBe("models");
    expect(settingsSubTabFromPath("computer", HARNESS_SETTINGS_SECTIONS)).toBe("computer");
    expect(settingsSubTabPath("robin", "models", HARNESS_SETTINGS_SECTIONS)).toBe("/agents/robin/settings");
    expect(settingsSubTabPath("robin", "computer", HARNESS_SETTINGS_SECTIONS)).toBe("/agents/robin/settings/computer");
    expect(HARNESS_ADVANCED_SECTIONS.tabs.map((tab) => tab.label)).toEqual(["Tools", "Dangerous"]);
    // Its harness builds its own prompt, so there is no Prompt to open.
    expect(advancedSubTabFromPath("prompt", HARNESS_ADVANCED_SECTIONS)).toBe("tools");
  });

  it("is an ordinary page for any other agent, and for a row the roster did not mark acp", () => {
    expect(harnessAgentControlPolicy({ executionKind: "embedded" })).toBeNull();
    expect(harnessAgentControlPolicy({ harness: CLAUDE_HARNESS })).toBeNull();
  });

  it("reads where its sessions start from the roster: its home here, no home on a paired computer", () => {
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

describe("a harness agent's model as the pages say it", () => {
  const catalogue = [{ id: "claude-sonnet-5", name: "Sonnet Five", provider: "anthropic" }];

  it("is the catalogue's name for a model it lists", () => {
    expect(harnessModelLabel("anthropic/claude-sonnet-5", catalogue)).toBe("Sonnet Five");
  });

  it("is a title made from the id for a model the catalogue lacks, never the raw ref", () => {
    expect(harnessModelLabel("anthropic/claude-opus-9", catalogue)).not.toContain("/");
    expect(harnessModelLabel("anthropic/claude-opus-9", catalogue)).toMatch(/opus/i);
  });

  it("does not name another provider's model of the same id", () => {
    expect(harnessModelLabel("other/claude-sonnet-5", catalogue)).not.toBe("Sonnet Five");
  });
});
