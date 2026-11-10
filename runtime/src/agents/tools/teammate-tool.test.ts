import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { createTeammateTool } from "./teammate-tool.js";

const config = {
  tools: {
    sessions: { visibility: "all" },
    agentToAgent: { enabled: true, allow: ["main"] },
  },
} as PlayerOneConfig;

describe("teammate tool", () => {
  it("exposes start, send and the wait that is only for an agent on a connected instance", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const schema = tool.parameters as {
      properties?: {
        action?: { anyOf?: Array<{ const?: string }> };
        message?: { description?: string };
        replyTo?: unknown;
      };
    };

    expect(tool.name).toBe("teammate");
    expect(schema.properties?.action?.anyOf?.map((entry) => entry.const)).toEqual(["start", "send", "wait"]);
    expect(schema.properties).toHaveProperty("hours");
    expect(tool.description).toContain("wait returns at once and never blocks");
    expect(schema.properties).toHaveProperty("replyTo");
    expect(tool.description).not.toContain("never copy a callback or return sessionKey");
    expect(tool.description).toContain("active target is interrupted or steered");
    expect(tool.description).toContain("idle target starts a turn");
    expect(tool.description).toContain("hopsRemaining");
    // How a send shows is the operator's setting, and the tool names it, so an
    // agent asked to show less changes the setting instead of how it answers.
    expect(tool.description).toContain("How sends show is the operator's team_chat_display setting");
    expect(tool.description).toContain("never narrate, repeat or announce one");
    expect(tool.description).not.toContain("visible in chat");
    expect(tool.description).not.toContain("NO_REPLY");
    expect(tool.description).not.toContain("acknowledge");
    expect(tool.description).not.toContain("Job-tagged");
    expect(schema.properties?.message?.description).toContain(
      "gateway attaches the authoritative sender route separately",
    );
    expect(schema.properties?.message?.description).toContain("do not put a callback or return sessionKey");
    expect(schema.properties?.message?.description).not.toContain("acknowledgement");
  });

  it("requires agentId for start and a sessionKey or label for send", async () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });

    await expect(
      tool.execute("start-1", { action: "start", title: "Test job", message: "Hello" }),
    ).resolves.toMatchObject({
      details: { status: "error", error: "agentId is required for start." },
    });
    await expect(
      tool.execute("start-2", {
        action: "start",
        title: "Test job",
        agentId: "researcher",
        label: "some-label",
        message: "Hello",
      }),
    ).resolves.toMatchObject({
      details: {
        status: "error",
        error: expect.stringContaining("start does not accept label."),
      },
    });
    await expect(tool.execute("send-1", { action: "send", message: "Hello" })).resolves.toMatchObject({
      details: { status: "error", error: "sessionKey or label is required for send." },
    });
    await expect(
      tool.execute("send-2", {
        action: "send",
        agentId: "researcher",
        sessionKey: "agent:researcher:main",
        message: "Hello",
      }),
    ).resolves.toMatchObject({
      details: {
        status: "error",
        error: expect.stringContaining("send does not accept agentId."),
      },
    });
  });

  it("still requires a message for start and send, now that the schema lets wait omit it", async () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });

    await expect(
      tool.execute("start-no-message", { action: "start", agentId: "researcher", title: "Test job" }),
    ).resolves.toMatchObject({ details: { status: "error", error: "message is required for start." } });
    await expect(
      tool.execute("send-no-message", { action: "send", sessionKey: "agent:researcher:main", message: "   " }),
    ).resolves.toMatchObject({ details: { status: "error", error: "message is required for send." } });
  });

  it("advertises label targeting for send", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const schema = tool.parameters as {
      properties?: { label?: { description?: string } };
    };
    expect(schema.properties).toHaveProperty("label");
    expect(schema.properties?.label?.description).toContain("label");
    expect(tool.description).toContain("label");
  });

  // Parity guard: the schema is flat, so nothing structural stops an optional
  // field being offered to an action that rejects it. `label` is send-only by
  // deliberate design (482841d33: it resolves an EXISTING session, and
  // set-label names one), and an agent reaching for it on start met a refusal
  // that named no alternative. These pin the field-to-action mapping in the
  // descriptions AND in the refusals, so the two cannot drift apart.
  describe("optional fields stay pinned to the action that accepts them", () => {
    const schemaOf = (tool: ReturnType<typeof createTeammateTool>) =>
      tool.parameters as {
        properties?: Record<string, { description?: string } | undefined>;
      };

    it("names the owning action in each action-scoped field description", () => {
      const props = schemaOf(createTeammateTool({ agentSessionKey: "agent:main:main", config })).properties;
      expect(props?.agentId?.description).toContain("action=start");
      expect(props?.label?.description).toContain("action=send");
      // sessionKey is the one field both actions legitimately take.
      expect(props?.sessionKey?.description).toContain("action=send");
      expect(props?.sessionKey?.description).toContain("action=start");
    });

    it("names action=start in the pinnedFiles and skills descriptions", () => {
      const props = schemaOf(createTeammateTool({ agentSessionKey: "agent:main:main", config })).properties;
      expect(props?.pinnedFiles?.description).toContain("action=start only");
      expect(props?.skills?.description).toContain("action=start only");
    });

    it("states label is not a naming mechanism, so start is not the place to reach for it", () => {
      const props = schemaOf(createTeammateTool({ agentSessionKey: "agent:main:main", config })).properties;
      expect(props?.label?.description).toContain("set-label");
    });

    it("refuses a misplaced field with the action that would accept it", async () => {
      const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });

      const startWithLabel = await tool.execute("parity-start", {
        action: "start",
        title: "Test job",
        agentId: "researcher",
        label: "some-label",
        message: "Hello",
      });
      const startError = textFromUnknown((startWithLabel.details as { error?: unknown } | undefined)?.error ?? "");
      expect(startError).toContain("start does not accept label");
      // The point of the fix: the refusal has to carry the way forward.
      expect(startError).toContain("set-label");
      expect(startError).toContain("action=send");

      const sendWithAgentId = await tool.execute("parity-send", {
        action: "send",
        agentId: "researcher",
        sessionKey: "agent:researcher:main",
        message: "Hello",
      });
      const sendError = textFromUnknown((sendWithAgentId.details as { error?: unknown } | undefined)?.error ?? "");
      expect(sendError).toContain("send does not accept agentId");
      expect(sendError).toContain("action=start");
    });
  });

  it("returns remaining causal hops to the caller", async () => {
    const tool = createTeammateTool({
      agentSessionKey: "agent:main:main",
      config,
      teamChatChain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
    });

    const result = await tool.execute("send-at-limit", {
      action: "send",
      sessionKey: "agent:researcher:subagent:chain-limit",
      message: "This would exceed the chain limit",
    });

    expect(result.details).toMatchObject({ status: "error", hopsRemaining: 0 });
    expect(result.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('"hopsRemaining": 0') }),
    );
  });
});
