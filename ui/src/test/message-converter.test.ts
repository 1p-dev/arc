import { describe, it, expect } from "vitest";
import { convertToThreadMessages, mapRawChatMessages, type RawChatMessage } from "@/lib/message-converter";

describe("message-converter compaction handling", () => {
  it("routes a compaction marker to a system divider item carrying the entry id", () => {
    const msgs: RawChatMessage[] = [
      { role: "user", content: "hello", messageId: "u1", transcriptSeqs: [1] },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "comp-abc" },
        messageId: "comp-abc",
        transcriptSeqs: [2],
      },
      { role: "assistant", content: "after compaction", messageId: "a1", transcriptSeqs: [3] },
    ];

    const out = convertToThreadMessages(msgs);

    const divider = out.find((m) => m.role === "system");
    expect(divider).toBeDefined();
    const custom = divider!.metadata?.custom as { compaction?: { id?: string } } | undefined;
    expect(custom?.compaction?.id).toBe("comp-abc");
    // The divider renders its own UI; the text content is intentionally empty.
    expect(divider!.content).toBe("");
    // It must not collapse the surrounding user/assistant turns.
    expect(out.some((m) => m.role === "user")).toBe(true);
    expect(out.some((m) => m.role === "assistant")).toBe(true);
  });

  it("still renders a plain (non-compaction) system message as text", () => {
    const out = convertToThreadMessages([
      { role: "system", content: "plain notice", messageId: "s9", transcriptSeqs: [99] },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("system");
    expect(out[0].content).toBe("plain notice");
    const custom = out[0].metadata?.custom as { compaction?: unknown } | undefined;
    expect(custom?.compaction).toBeUndefined();
  });

  it("gives two compaction markers distinct identities", () => {
    const out = convertToThreadMessages([
      { role: "system", content: "Compaction", compaction: { id: "c1" }, messageId: "c1", transcriptSeqs: [4] },
      { role: "assistant", content: "mid", messageId: "am", transcriptSeqs: [5] },
      { role: "system", content: "Compaction", compaction: { id: "c2" }, messageId: "c2", transcriptSeqs: [6] },
    ]);
    const ids = out
      .filter((m) => m.role === "system")
      .map((m) => (m.metadata?.custom as { compaction?: { id?: string } } | undefined)?.compaction?.id);
    expect(ids).toEqual(["c1", "c2"]);
  });
});

describe("message-converter team-chat identity", () => {
  it("keeps the same UI id when a live preview becomes a durable transcript row", () => {
    const teamChat = {
      threadId: "thread-live",
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:main",
      deliveryMode: "wake" as const,
      direction: "outgoing" as const,
      runId: "target-run",
    };
    const preview = convertToThreadMessages([
      {
        role: "user",
        content: "Please investigate",
        messageId: "live-team-chat:call-1:0",
        teamChat,
      },
    ]);
    const durable = convertToThreadMessages([
      {
        role: "user",
        content: "Please investigate",
        messageId: "stored-message",
        transcriptSeqs: [8],
        teamChat,
      },
    ]);

    expect(preview[0]?.id).toBe(durable[0]?.id);
  });
});

describe("message-converter system entries", () => {
  it("routes a system-notice to the system slot from the raw openclawSystem field (no __openclaw.kind)", () => {
    // The paged history reader (chat.history.page) and the live broadcasters
    // attach only {id,seq} and never lift kind:"system" -- but they preserve the
    // raw openclawSystem field. The UI must still route the notice to the system
    // slot from that typed field, not render it as a user bubble.
    const raw = [
      {
        role: "user",
        content: "[system] Voice call started: replies on this session are now spoken aloud.",
        openclawSystem: {
          type: "system-notice",
          severity: "info",
          forwardToModel: true,
          rollupKey: "voice:call-started",
          data: { source: "voice", event: "call-started" },
        },
        __openclaw: { seq: 7 },
      },
    ];
    const mapped = mapRawChatMessages(raw);
    expect(mapped[0].system?.type).toBe("system-notice");
    expect(mapped[0].system?.severity).toBe("info");

    const out = convertToThreadMessages(mapped);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("system");
    // The [system] prefix is stripped for display; the model still reads it.
    expect(out[0].content).toBe(
      "Voice call started: replies on this session are now spoken aloud.",
    );
    const custom = out[0].metadata?.custom as { system?: { type?: string } } | undefined;
    expect(custom?.system?.type).toBe("system-notice");
  });

  it("routes via the surfaced __openclaw.kind:'system' envelope when present", () => {
    const raw = [
      {
        role: "user",
        content: "[system] Surface attached: site-assist panel.",
        __openclaw: { seq: 9, kind: "system", system: { type: "system-notice", severity: "info" } },
      },
    ];
    const out = convertToThreadMessages(mapRawChatMessages(raw));
    expect(out[0].role).toBe("system");
    expect(out[0].content).toBe("Surface attached: site-assist panel.");
  });

  it("leaves an ordinary user message untouched (no openclawSystem)", () => {
    const out = convertToThreadMessages(
      mapRawChatMessages([{ role: "user", content: "just a normal message", __openclaw: { seq: 3 } }]),
    );
    expect(out[0].role).toBe("user");
  });
});

describe("message-converter typed team chat", () => {
  const incoming = {
    threadId: "thread-1",
    fromAgentId: "researcher",
    fromSessionKey: "agent:researcher:subagent:a2a-thread-1",
    toAgentId: "main",
    toSessionKey: "agent:main:main",
    deliveryMode: "wake" as const,
    direction: "incoming" as const,
    runId: "run-1",
  };

  it("carries first-class metadata on user records before legacy provenance", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "Exact answer",
        teamChat: incoming,
        provenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:legacy:main",
        },
        __openclaw: { seq: 40 },
      },
    ]);
    expect(mapped[0].teamChat).toEqual(incoming);

    const converted = convertToThreadMessages(mapped);
    expect(converted[0].role).toBe("user");
    expect(converted[0].metadata?.custom).toMatchObject({
      teamChat: incoming,
      interSession: { sourceSessionKey: "agent:legacy:main" },
    });
  });

  it("carries outgoing metadata on assistant replies", () => {
    const outgoing = {
      ...incoming,
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-1",
      direction: "outgoing" as const,
      paused: true,
    };
    const converted = convertToThreadMessages(
      mapRawChatMessages([
        {
          role: "assistant",
          content: [{ type: "text", text: "I sent this" }],
          teamChat: outgoing,
          __openclaw: { seq: 41 },
        },
      ]),
    );
    expect(converted[0].role).toBe("assistant");
    expect(converted[0].metadata?.custom).toMatchObject({ teamChat: outgoing });
  });
});

describe("message-converter user command display cleaning", () => {
  it("strips the [date] envelope and clientId marker from a command turn", () => {
    const out = convertToThreadMessages([
      {
        role: "user",
        content:
          "[Sun 2026-05-24 00:42 GMT+2] /compact\n<!-- clientId:7a0870d5-018c-4140-86e3-1f6d9d10b55c -->",
        messageId: "cmd1",
        transcriptSeqs: [20],
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].content).toBe("/compact");
  });

  it("strips the leading injected timestamp from normal prose (no slash command)", () => {
    // Timestamp injection was removed; the leading `[DOW date time tz]` form is
    // stripped from display so historical turns don't show it.
    const out = convertToThreadMessages([
      { role: "user", content: "[Tue 2026-05-12 21:16 GMT+2] check speed now", messageId: "cmd2", transcriptSeqs: [21] },
    ]);
    expect(out[0].content).toBe("check speed now");
  });

  it("leaves a non-timestamp leading bracket intact (narrow strip)", () => {
    const out = convertToThreadMessages([
      { role: "user", content: "[note] remember the milk", messageId: "cmd2b", transcriptSeqs: [23] },
    ]);
    expect(out[0].content).toBe("[note] remember the milk");
  });

  it("strips the trailing injected timestamp comment from a normal message", () => {
    const out = convertToThreadMessages([
      {
        role: "user",
        content: "what time is it? <!-- [Wed 2026-03-11 23:51 PDT] -->",
        messageId: "cmd2c",
        transcriptSeqs: [24],
      },
    ]);
    expect(out[0].content).toBe("what time is it?");
  });

  it("strips a trailing clientId marker from a normal message", () => {
    const out = convertToThreadMessages([
      { role: "user", content: "hello there\n<!-- clientId:abc-123 -->", messageId: "cmd3", transcriptSeqs: [22] },
    ]);
    expect(out[0].content).toBe("hello there");
  });
});
