// The one line a chat gets when its agent's type changed since it last ran:
// from what the chat was told to what is true now, once, and never on a guess.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";

const state = vi.hoisted(() => ({
  profile: "worker",
  rowUnreadable: false,
  toolConfig: null as { group: string; alsoAllow: string[]; deny: string[] } | null,
}));

vi.mock("../agent-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-profiles/store.js")>()),
  readAgentProfileRow: () => {
    if (state.rowUnreadable) {
      throw new Error("database is locked");
    }
    return undefined;
  },
}));
vi.mock("../agent-profiles/resolve.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-profiles/resolve.js")>()),
  resolveAgentProfileId: () => state.profile,
}));
vi.mock("../tools/registry/agent-tool-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/registry/agent-tool-config.js")>()),
  getAgentToolConfig: () => state.toolConfig,
}));

const { agentTypeLineEntry, readAgentTypeForChat, recordedAgentType } = await import("./agent-type-line.js");

const SECOND = "Its tools and skills are different from here on.";

function line(from: string | undefined, to: string | undefined, transcriptMessages: unknown[] = []) {
  return agentTypeLineEntry({ current: to, recorded: from, recordedAt: 1_000, transcriptMessages });
}

/** The line as a run leaves it in the transcript. */
function told(from: string, to: string, now: number): unknown {
  const entry = line(from, to);
  if (!entry) {
    throw new Error("expected a line");
  }
  return buildSystemEntryMessage({ type: entry.type, text: entry.text, data: entry.data, now });
}

beforeEach(() => {
  state.profile = "worker";
  state.rowUnreadable = false;
  state.toolConfig = null;
});

describe("agentTypeLineEntry", () => {
  it("names both types as the Tools page's picker does, in both directions", () => {
    expect(line("worker", "coding")).toMatchObject({
      type: "system-notice",
      text: `This agent's type was changed from Worker to Coding. ${SECOND}`,
      data: { source: "agent-type", from: "worker", to: "coding" },
    });
    expect(line("coding", "worker")?.text).toBe(`This agent's type was changed from Coding to Worker. ${SECOND}`);
  });

  it("names the group of an agent that was neither, and nothing for tools written by hand", () => {
    expect(line("coordinator", "coding")?.text).toBe(
      `This agent's type was changed from Coordinator to Coding. ${SECOND}`,
    );
    expect(line("custom", "coding")?.text).toBe(`This agent's type was changed to Coding. ${SECOND}`);
  });

  it("says nothing when the type is the one the chat last ran with, as after a change taken back", () => {
    expect(line("worker", "worker")).toBeUndefined();
  });

  it("says nothing with no type on record, an unreadable type now, or a move to another group", () => {
    expect(line(undefined, "coding")).toBeUndefined();
    expect(line("worker", undefined)).toBeUndefined();
    expect(line("worker", "coordinator")).toBeUndefined();
    expect(line("worker", "custom")).toBeUndefined();
  });

  it("does not repeat a line a run wrote before its record was saved, and goes on from it", () => {
    const transcript = [told("worker", "coding", 2_000), { role: "user", content: "Hello", timestamp: 2_001 }];

    expect(line("worker", "coding", transcript)).toBeUndefined();
    expect(line("worker", "worker", transcript)?.text).toContain("from Coding to Worker");
  });

  it("goes by the record when the chat's last line is older than it", () => {
    expect(line("worker", "coding", [told("worker", "coding", 500)])?.text).toContain("from Worker to Coding");
  });
});

describe("recordedAgentType", () => {
  const row = (sessionId: string) =>
    ({ systemPromptReport: { sessionId, agentType: "worker" } }) as unknown as SessionEntry;

  it("reads the type of this transcript's last run only", () => {
    expect(recordedAgentType(row("s-1"), "s-1")).toBe("worker");
    expect(recordedAgentType(row("s-old"), "s-1")).toBeUndefined();
    expect(recordedAgentType(undefined, "s-1")).toBeUndefined();
  });
});

describe("readAgentTypeForChat", () => {
  const config = (tools: Record<string, unknown>) =>
    ({ agents: { list: [{ id: "helper", tools }] } }) as unknown as PlayerOneConfig;

  it("is the agent's profile", () => {
    state.profile = "coding";
    expect(readAgentTypeForChat("helper", config({ profile: "coding" }))).toBe("coding");
    expect(readAgentTypeForChat("helper", undefined)).toBe("coding");
  });

  it("is custom for tools written by hand, until an override is stored over them", () => {
    const handWritten = config({ allow: ["read"] });
    expect(readAgentTypeForChat("helper", handWritten)).toBe("custom");
    state.toolConfig = { group: "worker", alsoAllow: [], deny: [] };
    expect(readAgentTypeForChat("helper", handWritten)).toBe("worker");
  });

  it("is unknown, never a guess, when the row cannot be read", () => {
    state.rowUnreadable = true;
    expect(readAgentTypeForChat("helper", undefined)).toBeUndefined();
  });
});
