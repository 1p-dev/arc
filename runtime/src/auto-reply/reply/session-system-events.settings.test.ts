import { beforeEach, describe, expect, it } from "vitest";
import { enqueueSystemEvent, resetSystemEventsForTest } from "../../infra/system-events.js";
import { sessionSettingsSlot } from "../../sessions/settings-change.js";
import { drainSystemEventsEntry } from "./session-system-events.js";

// A setting changed several times before one turn: the chat shows every
// change, the model reads only the newest, so the agent is not fed a stack of
// superseded settings. An earlier turn's notice stays in the model's history,
// which is never cut (agents/system-message-context.ts).

const SESSION_KEY = "agent:main:aa:settings-newest";

function drain() {
  return drainSystemEventsEntry({ cfg: {}, sessionKey: SESSION_KEY, isMainSession: false, isNewSession: false });
}

describe("sessionSettingsSlot", () => {
  it("names the setting a change notice is about, and nothing for any other event", () => {
    expect(sessionSettingsSlot("mode:compaction")).toBe("compaction");
    expect(sessionSettingsSlot("MODE:Thinking")).toBe("thinking");
    expect(sessionSettingsSlot("model:anthropic/claude-x")).toBe("model");
    expect(sessionSettingsSlot("model:reset:anthropic/claude-x")).toBe("model");
    for (const other of [undefined, null, "", "hook:1", "cron:job", "mode:unknown", "discord:reaction:added"]) {
      expect(sessionSettingsSlot(other)).toBeUndefined();
    }
  });
});

describe("a setting's changes queued before one turn", () => {
  beforeEach(() => resetSystemEventsForTest());

  it("reach the model as the newest change only, beside every other event, and the chat as each", async () => {
    for (const percent of [50, 30, 20, 25]) {
      enqueueSystemEvent(`Compaction settings changed: trigger ${percent}%. They apply from the next run.`, {
        sessionKey: SESSION_KEY,
        contextKey: "mode:compaction",
      });
    }
    enqueueSystemEvent("Reaction added: :thumbsup: on message 42", { sessionKey: SESSION_KEY });
    enqueueSystemEvent("Thinking level set to high.", { sessionKey: SESSION_KEY, contextKey: "mode:thinking" });

    const entry = await drain();

    if (!entry) {
      throw new Error("expected a system-events entry");
    }
    const lines = entry.text.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^System: \[[^\]]+\] Compaction settings changed: trigger 25%\./);
    expect(lines[1]).toContain("Reaction added");
    expect(lines[2]).toContain("Thinking level set to high.");
    expect(entry.text).not.toMatch(/trigger (50|30|20)%/);
    // The chat draws every change; a thinking change has its own divider.
    const shown = (entry.data as { events: Array<{ text: string }> }).events.map((event) => event.text);
    expect(shown.filter((text) => text.startsWith("Compaction settings changed"))).toHaveLength(4);
    expect(shown).toContain("Reaction added: :thumbsup: on message 42");
  });

  it("keep each setting's own newest, a model switch included", async () => {
    enqueueSystemEvent("Model switched to a/one.", { sessionKey: SESSION_KEY, contextKey: "model:a/one" });
    enqueueSystemEvent("Fast mode enabled.", { sessionKey: SESSION_KEY, contextKey: "mode:fast" });
    enqueueSystemEvent("Model switched to a/two.", { sessionKey: SESSION_KEY, contextKey: "model:a/two" });

    const entry = await drain();

    expect(entry?.text).not.toContain("a/one");
    expect(entry?.text).toContain("Model switched to a/two.");
    expect(entry?.text).toContain("Fast mode enabled.");
  });
});
