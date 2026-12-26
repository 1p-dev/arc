import { describe, expect, it } from "vitest";
import type { TranscriptEntry } from "../../ui-cards/rebuild.js";
import { chatWentOnAfter, costsMoreThanSaid, readStoredCard, waitingMessageOf } from "./stored-card.js";

const WAY = {
  ref: "openai-codex/gpt-6.2-astra",
  name: "GPT-6.2 Astra",
  account: "Work",
  profileId: "openai-codex:work",
  bill: "may_bill",
};

const FROM_OWNER = { kind: "external_user", sourceChannel: "webchat" };

/** A transcript in which each entry hangs from the one before it. */
function transcript(...entries: Array<Partial<TranscriptEntry> & { id: string }>): TranscriptEntry[] {
  return entries.map((entry, index) => ({
    type: "message",
    parentId: entries[index - 1]?.id ?? null,
    timestamp: "2026-12-24T11:00:00.000Z",
    ...entry,
  }));
}

function user(id: string, text = "What's the weather?", provenance: unknown = FROM_OWNER) {
  return { id, message: { role: "user", content: [{ type: "text", text }], provenance } };
}

function assistant(id: string, content: unknown[], stopReason = "stop") {
  return { id, message: { role: "assistant", content, stopReason } };
}

function system(id: string, type: string, data?: Record<string, unknown>) {
  return { id, message: { role: "user", content: "[system] x", playerOneSystem: { type, severity: "info", data } } };
}

function card(id: string, noAnswer: Record<string, unknown> = {}) {
  return system(id, "rate-limit", {
    modelFailure: { noAnswer: { use: WAY, mayHaveActed: false, ownMessage: true, ...noAnswer } },
  });
}

describe("readStoredCard", () => {
  it("reads each step's model and account", () => {
    const [entry] = transcript(card("c1"));
    expect(readStoredCard(entry)).toEqual({
      steps: {
        use: {
          provider: "openai-codex",
          model: "gpt-6.2-astra",
          name: "GPT-6.2 Astra",
          account: "Work",
          profileId: "openai-codex:work",
          bill: "may_bill",
        },
      },
      mayHaveActed: false,
      ownMessage: true,
    });
  });

  it("keeps a slash inside the model's own id", () => {
    const [entry] = transcript(card("c1", { use: { ...WAY, ref: "openrouter/meta/llama" } }));
    expect(readStoredCard(entry)?.steps.use).toMatchObject({ provider: "openrouter", model: "meta/llama" });
  });

  it.each([
    ["no account", { ...WAY, profileId: undefined }],
    ["no provider", { ...WAY, ref: "gpt-6.2-astra" }],
    ["a bill it doesn't know", { ...WAY, bill: "maybe" }],
  ])("offers no step with %s", (_name, use) => {
    const [entry] = transcript(card("c1", { use }));
    expect(readStoredCard(entry)?.steps.use).toBeUndefined();
  });

  it("takes what the card doesn't say as the answer that sends nothing", () => {
    const [entry] = transcript(card("c1", { mayHaveActed: undefined, ownMessage: undefined }));
    expect(readStoredCard(entry)).toMatchObject({ mayHaveActed: true, ownMessage: false });
  });

  it("is no card for a person's message or another system entry", () => {
    const [message, notice] = transcript(user("u1"), system("s1", "rate-limit", { rawError: "429" }));
    expect(readStoredCard(message)).toBeUndefined();
    expect(readStoredCard(notice)).toBeUndefined();
    expect(readStoredCard(undefined)).toBeUndefined();
  });
});

describe("chatWentOnAfter", () => {
  it("stays on the card behind notices and settings", () => {
    const entries = transcript(user("u1"), card("c1"), system("s1", "system-events"), {
      id: "m1",
      type: "model_change",
    });
    expect(chatWentOnAfter(entries, "c1")).toBe(false);
  });

  it.each([
    ["a new message", user("u2")],
    ["a reply", assistant("a1", [{ type: "text", text: "Sunny." }])],
    ["a newer card", card("c2")],
    ["a compaction", { id: "k1", type: "compaction" }],
    ["a voice request", system("s1", "voice-request")],
    ["a timer callback", system("s1", "timer-callback")],
    ["a job completion", system("s1", "job-completion")],
    ["a gateway restart notice", system("s1", "gateway-restart")],
    ["a run-incomplete notice", system("s1", "run-incomplete")],
    ["an api error notice", system("s1", "api-error")],
  ])("has gone on after %s", (_name, entry) => {
    expect(chatWentOnAfter(transcript(user("u1"), card("c1"), entry), "c1")).toBe(true);
  });

  const pressed = { choice: "use", name: "x", account: "x", at: 1, runId: "run-2" };

  it.each([
    ["its run's failure", system("s1", "api-error", { runId: "run-2" })],
    ["its run's refusal by a restart", system("s1", "gateway-restart", { runId: "run-2" })],
    ["the failure of an earlier press that sent nothing", system("s1", "auth", { runId: "run-1" })],
    ["how its run's summary is going", system("s1", "compaction", { source: "compaction", runId: "run-2" })],
    ["the memory reminder", system("s1", "system-notice", { source: "memory-reminder" })],
  ])("stays on a pressed card behind %s", (_name, entry) => {
    const entries = transcript(user("u1"), card("c1", { pressed, unsentRuns: ["run-1"] }), entry);
    expect(chatWentOnAfter(entries, "c1")).toBe(false);
  });

  it.each([
    ["another run's failure", system("s1", "api-error", { runId: "run-9" })],
    ["another run's summary", system("s1", "compaction", { source: "compaction", runId: "run-9" })],
    ["another notice of Arc's", system("s1", "system-notice", { source: "account-pools" })],
    ["work its run started", system("s1", "job-completion", { runId: "run-2" })],
    ["a card its run left", card("c2")],
  ])("has gone on from a pressed card after %s", (_name, entry) => {
    expect(chatWentOnAfter(transcript(user("u1"), card("c1", { pressed }), entry), "c1")).toBe(true);
  });

  it("leaves out the status lines of its own summary too", () => {
    const status = (id: string, state: string) => system(id, "compaction", { source: "compaction", state });
    const summary = [
      status("s1", "requested"),
      status("s2", "running"),
      { id: "k1", type: "compaction" },
      status("s3", "completed"),
    ];
    expect(chatWentOnAfter(transcript(user("u1"), card("c1"), ...summary), "c1", true)).toBe(false);
    expect(chatWentOnAfter(transcript(user("u1"), card("c1"), ...summary), "c1")).toBe(true);
    expect(chatWentOnAfter(transcript(user("u1"), card("c1"), ...summary, user("u2")), "c1", true)).toBe(true);
  });

  it("leaves out a summary that the message's own run made, and nothing else", () => {
    const summary = { id: "k1", type: "compaction" };
    expect(chatWentOnAfter(transcript(user("u1"), card("c1"), summary), "c1", true)).toBe(false);
    expect(chatWentOnAfter(transcript(user("u1"), card("c1"), summary, user("u2")), "c1", true)).toBe(true);
  });

  it("has gone on when the card isn't in this chat", () => {
    expect(chatWentOnAfter(transcript(user("u1"), card("c1")), "elsewhere")).toBe(true);
  });
});

describe("waitingMessageOf", () => {
  it("finds the owner's message behind failed replies and notices", () => {
    const entries = transcript(
      assistant("a0", [{ type: "text", text: "Hello." }]),
      user("u1"),
      assistant("a1", [], "error"),
      system("s1", "model-fallback"),
      card("c1"),
    );
    expect(waitingMessageOf(entries, "c1")).toEqual({ kind: "found", text: "What's the weather?", fromOwner: true });
  });

  it("finds the message of a second card behind the first one and what its run wrote", () => {
    const entries = transcript(
      user("u1"),
      card("c1"),
      system("s1", "system-notice", { source: "memory-reminder" }),
      system("s2", "compaction", { source: "compaction", state: "failed" }),
      system("s3", "api-error", { runId: "run-1" }),
      card("c2"),
    );
    expect(waitingMessageOf(entries, "c2")).toMatchObject({ kind: "found", text: "What's the weather?" });
  });

  it.each(["gateway-restart", "api-error", "run-incomplete"])("steps over a %s entry above the card", (type) => {
    const entries = transcript(user("u1"), system("s1", type), card("c1"));
    expect(waitingMessageOf(entries, "c1")).toMatchObject({ kind: "found", text: "What's the weather?" });
  });

  it("says so when an earlier try may have done something", () => {
    const entries = transcript(user("u1"), card("c1", { mayHaveActed: true }), card("c2"));
    expect(waitingMessageOf(entries, "c2").kind).toBe("acted");
  });

  it.each([
    ["a contact", { kind: "external_user", sourceChannel: "whatsapp" }, false],
    ["a contact by origin", { kind: "external_user", sourceChannel: "webchat", origin: "contact" }, false],
    ["another agent", { kind: "inter_session" }, false],
    ["nobody named", undefined, false],
    ["the owner, queued", { kind: "external_user", origin: "operator" }, true],
  ])("reads a message from %s", (_name, provenance, fromOwner) => {
    const entries = transcript(user("u1", "Hi", provenance ?? null), card("c1"));
    expect(waitingMessageOf(entries, "c1")).toMatchObject({ kind: "found", fromOwner });
  });

  it("says so when a tool ran after the message", () => {
    const called = assistant("a1", [{ type: "toolCall", id: "t1", name: "exec" }], "toolUse");
    const result = { id: "r1", message: { role: "toolResult", content: [] } };
    expect(waitingMessageOf(transcript(user("u1"), called, card("c1")), "c1").kind).toBe("acted");
    expect(waitingMessageOf(transcript(user("u1"), called, result, card("c1")), "c1").kind).toBe("acted");
  });

  it("finds none behind a finished reply, a compaction, a work-bearing system entry, or another chat's card", () => {
    const reply = assistant("a1", [{ type: "text", text: "Sunny." }]);
    expect(waitingMessageOf(transcript(user("u1"), reply, card("c1")), "c1").kind).toBe("none");
    expect(waitingMessageOf(transcript(user("u1"), { id: "k1", type: "compaction" }, card("c1")), "c1").kind).toBe(
      "none",
    );
    expect(waitingMessageOf(transcript(user("u1"), system("v1", "voice-request"), card("c1")), "c1").kind).toBe("none");
    expect(waitingMessageOf(transcript(user("u1"), system("t1", "timer-callback"), card("c1")), "c1").kind).toBe(
      "none",
    );
    expect(waitingMessageOf(transcript(user("u1"), card("c1")), "elsewhere").kind).toBe("none");
  });
});

describe("costsMoreThanSaid", () => {
  it("compares with what the card said", () => {
    expect(costsMoreThanSaid("bills", "may_bill")).toBe(true);
    expect(costsMoreThanSaid("may_bill", "cannot_bill")).toBe(true);
    expect(costsMoreThanSaid("bills", "bills")).toBe(false);
    expect(costsMoreThanSaid("may_bill", "plan_credits")).toBe(false);
  });
});
