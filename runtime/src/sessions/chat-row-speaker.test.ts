import { describe, expect, it } from "vitest";
import { chatRowSpeaker, type ChatRowSpeakerKind } from "./chat-row-speaker.js";

/**
 * Who said an indexed chat row, from the chat's key and the row's role (audit
 * item A3). A user row is the operator's only on the operator's own surfaces;
 * anywhere a stranger can write it is an external sender's, and in a public
 * chat every user row is a visitor's. The fence rule rides with the answer.
 */
describe("the speaker of an indexed chat row", () => {
  it.each<{
    rule: string;
    sessionKey: string;
    docType?: string;
    role?: string;
    publicChat?: boolean;
    kind: ChatRowSpeakerKind;
    label: string;
    untrusted: boolean;
  }>([
    {
      rule: "a user row in the web chat is the operator's",
      sessionKey: "agent:main:aa:6f1c2b9e",
      role: "user",
      kind: "operator",
      label: "operator",
      untrusted: false,
    },
    {
      rule: "a user row in the agent's main chat is the operator's",
      sessionKey: "agent:main:main",
      role: "user",
      kind: "operator",
      label: "operator",
      untrusted: false,
    },
    {
      rule: "an assistant row is the chat's own agent's",
      sessionKey: "agent:writer:aa:1",
      role: "assistant",
      kind: "agent",
      label: "agent writer",
      untrusted: false,
    },
    {
      rule: "a subagent chat's user row is the agent that spawned it",
      sessionKey: "agent:writer:subagent:9f2",
      role: "user",
      kind: "other_agent",
      label: "another agent",
      untrusted: false,
    },
    {
      rule: "a cron chat's user row is the scheduled job",
      sessionKey: "agent:main:cron:daily:run:7",
      role: "user",
      kind: "scheduled_job",
      label: "scheduled job",
      untrusted: false,
    },
    {
      rule: "a channel DM's user row is an external sender, named by channel and id",
      sessionKey: "agent:main:telegram:default:direct:447700900123",
      role: "user",
      kind: "external",
      label: "external sender via telegram 447700900123",
      untrusted: true,
    },
    {
      rule: "a group chat's user row is an external sender, named by channel and group",
      sessionKey: "agent:main:slack:channel:c0123",
      role: "user",
      kind: "external",
      label: "external sender via slack c0123",
      untrusted: true,
    },
    {
      rule: "an A2A chat's user row is an external sender",
      sessionKey: "agent:main:a2a:4c1d",
      role: "user",
      kind: "external",
      label: "external sender via a2a",
      untrusted: true,
    },
    {
      rule: "an inbound email hook's user row is an external sender",
      sessionKey: "agent:main:hook:gmail:abc",
      role: "user",
      kind: "external",
      label: "external sender via email",
      untrusted: true,
    },
    {
      rule: "every user row of a public chat is a visitor's, with its channel",
      sessionKey: "agent:support:telegram:default:direct:4477",
      role: "user",
      publicChat: true,
      kind: "visitor",
      label: "visitor via telegram 4477",
      untrusted: true,
    },
    {
      rule: "a public chat's user row is a visitor's even on the operator's own surfaces",
      sessionKey: "agent:support:main",
      role: "user",
      publicChat: true,
      kind: "visitor",
      label: "visitor",
      untrusted: true,
    },
    {
      rule: "a public chat's agent replies are fenced too: written in reply to a stranger",
      sessionKey: "agent:support:a2a:77",
      role: "assistant",
      publicChat: true,
      kind: "agent",
      label: "agent support",
      untrusted: true,
    },
    {
      rule: "a chat's title row is the title",
      sessionKey: "agent:main:aa:1",
      docType: "session",
      kind: "title",
      label: "chat title",
      untrusted: false,
    },
    {
      rule: "a channel chat's title is made from a stranger's words, so it is fenced",
      sessionKey: "agent:main:telegram:default:direct:999",
      docType: "session",
      kind: "title",
      label: "chat title",
      untrusted: true,
    },
    {
      rule: "a compaction report is the summary, fenced in a public chat",
      sessionKey: "agent:support:aa:1",
      docType: "compaction_report",
      publicChat: true,
      kind: "summary",
      label: "compaction summary",
      untrusted: true,
    },
  ])("$rule", ({ sessionKey, docType, role, publicChat = false, kind, label, untrusted }) => {
    const speaker = chatRowSpeaker({ sessionKey, docType: docType ?? "session_message", role, publicChat });
    expect(speaker).toMatchObject({ kind, label, untrusted, publicChat });
  });

  it("names the chat's agent on every speaker", () => {
    expect(
      chatRowSpeaker({ sessionKey: "agent:support:telegram:default:direct:1", role: "user", publicChat: true }),
    ).toMatchObject({ agentId: "support", channel: "telegram", identity: "1" });
  });
});
