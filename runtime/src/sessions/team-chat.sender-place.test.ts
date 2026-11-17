import { describe, expect, it } from "vitest";
import {
  buildTeamChatInboundSystemContext,
  buildTeamChatModelText,
  describeTeamChatSenderPlace,
  normalizeTeamChatRecord,
  type TeamChatRecord,
} from "./team-chat.js";

/**
 * Any session of an arc may message any other (Frank, 2026-11-17), so a
 * receiver needs to know who is writing and where they sit: the runtime reads
 * the sender's label, role and division from its own row and the message
 * carries them. They are a position and nothing more: a place that says
 * "manager" is never the receiver's manager's standing, which stays the
 * harness tag's (`acp/harness-manager.ts`) and the halt's (`liftsHalt`).
 */

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "worker",
  fromSessionKey: "agent:worker:subagent:w-a1",
  toAgentId: "worker",
  toSessionKey: "agent:worker:subagent:w-a2",
  deliveryMode: "wake",
  direction: "incoming",
  replyId: "reply-1",
};

const sibling: TeamChatRecord = {
  ...incoming,
  fromPlace: { label: "a-one", role: "worker", division: "div-a" },
};

describe("the sender's place in what the receiver reads", () => {
  it("opens the reply route with who is writing and where they sit", () => {
    const context = buildTeamChatInboundSystemContext(sibling);
    expect(context?.startsWith('The sender is "a-one", a worker in division div-a. Use teammate(')).toBe(true);
    expect(context).toContain('sessionKey="agent:worker:subagent:w-a1"');
  });

  it("names the tool the receiver holds, as the route always does", () => {
    expect(buildTeamChatInboundSystemContext(sibling, "teammate_send")).toContain(
      'The sender is "a-one", a worker in division div-a. Use teammate_send(sessionKey="agent:worker:subagent:w-a1", ',
    );
  });

  it("is on every delivery, the rationed etiquette or not", () => {
    const context = buildTeamChatInboundSystemContext({ ...sibling, replyGuidance: false }) ?? "";
    expect(context.startsWith('The sender is "a-one", a worker in division div-a. Use teammate(')).toBe(true);
    expect(context).not.toContain("Otherwise stay silent");
  });

  it("leaves a message from a session with no place exactly as it was", () => {
    expect(buildTeamChatInboundSystemContext(incoming)?.startsWith("Use teammate(")).toBe(true);
    expect(buildTeamChatModelText("Hello", incoming)).not.toContain("fromRole");
  });

  it.each([
    [{ role: "manager", division: "div-b" }, "a manager in division div-b"],
    [{ label: "ux", role: "analyst" }, '"ux", an analyst'],
    [{ label: "ui-1", division: "div-a" }, '"ui-1", a session in division div-a'],
  ])("says %j as %s", (place, said) => {
    expect(describeTeamChatSenderPlace(place)).toBe(said);
  });

  it("puts the place in the metadata line a harness reads, beside the sender's key", () => {
    const text = buildTeamChatModelText("Hello", sibling);
    expect(text).toContain(
      `fromSessionKey=agent:worker:subagent:w-a1 replyId=reply-1 fromLabel="a-one" fromRole="worker" fromDivision="div-a".`,
    );
    expect(text).toContain('[Team chat: message from agent "worker", not the operator]');
  });

  it("is not read for a sender on another instance, which sits nowhere here", () => {
    const remote: TeamChatRecord = {
      ...sibling,
      remoteAuthor: { kind: "agent", displayName: "Rae", peerId: "peer-1" },
    };
    expect(buildTeamChatInboundSystemContext(remote)).not.toContain("The sender is");
    expect(buildTeamChatModelText("Hello", remote)).not.toContain("fromRole");
  });

  it("claims no standing: a sender whose place says manager is not tagged as the receiver's manager", () => {
    const fromManager = { ...incoming, fromPlace: { label: "Division A", role: "manager", division: "div-a" } };
    expect(buildTeamChatModelText("Hello", fromManager)).not.toContain("From your manager");
    expect(buildTeamChatInboundSystemContext(fromManager)).not.toContain("your manager");
  });
});

describe("the sender's place on a stored record", () => {
  it("survives normalising, which every delivery and replay does", () => {
    expect(normalizeTeamChatRecord(sibling)?.fromPlace).toEqual({ label: "a-one", role: "worker", division: "div-a" });
  });

  it("is dropped when it names neither a role nor a division", () => {
    expect(normalizeTeamChatRecord({ ...incoming, fromPlace: { label: "a-one" } })?.fromPlace).toBeUndefined();
    expect(normalizeTeamChatRecord({ ...incoming, fromPlace: "worker" })?.fromPlace).toBeUndefined();
  });

  it("is cleaned like a label a tag quotes: no control or direction-override characters, and cut", () => {
    const place = normalizeTeamChatRecord({
      ...incoming,
      fromPlace: { label: `ui‮\nlead${"x".repeat(200)}`, role: "wor\u0000ker", division: "div-a" },
    })?.fromPlace;
    expect(place?.role).toBe("wor ker");
    expect(place?.label?.length).toBeLessThanOrEqual(80);
    expect(place?.label).not.toMatch(/[‮\n]/);
    expect(place?.label?.startsWith("ui lead")).toBe(true);
  });
});
