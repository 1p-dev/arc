import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { validateSessionsPatchParams } from "./protocol/index.js";
import { applySessionsPatchToStore } from "./sessions-patch.js";

// A chat's own show, compact or hide for its messages between agents (Chat
// settings, This chat, Messages), over the operator's value for every chat.
// sessions.patch is its one writer; the UI reads it off session_index.get.

const KEY = "agent:main:aa:one";

function existing(teamChatDisplay?: SessionEntry["teamChatDisplay"]): Record<string, SessionEntry> {
  return { [KEY]: { sessionId: "s-1", updatedAt: 1, ...(teamChatDisplay ? { teamChatDisplay } : {}) } };
}

async function patch(store: Record<string, SessionEntry>, teamChatDisplay: unknown) {
  return await applySessionsPatchToStore({
    cfg: {} as PlayerOneConfig,
    store,
    storeKey: KEY,
    patch: { key: KEY, teamChatDisplay } as never,
  });
}

describe("sessions.patch teamChatDisplay, a chat's own display of its messages between agents", () => {
  it("keeps the mode it is given on the chat's record", async () => {
    const store = existing();
    const result = await patch(store, "hide");

    expect(result.ok && result.entry.teamChatDisplay).toBe("hide");
    expect(store[KEY]?.teamChatDisplay).toBe("hide");
  });

  it("goes back to following every chat's value on null, leaving no field behind", async () => {
    const result = await patch(existing("compact"), null);

    expect(result.ok).toBe(true);
    expect(result.ok && result.entry).not.toHaveProperty("teamChatDisplay");
  });

  it("refuses a word that is not a mode and keeps what the chat had", async () => {
    const store = existing("compact");
    const result = await patch(store, "folded");

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain('"show"|"compact"|"hide"');
    expect(store[KEY]?.teamChatDisplay).toBe("compact");
  });

  it("tells the agent nothing: a display choice is not a change of the chat's settings", async () => {
    const result = await patch(existing(), "compact");

    expect(result.ok && result.changes).toBeUndefined();
  });

  it("is a field of the RPC, the three modes or null", () => {
    for (const teamChatDisplay of ["show", "compact", "hide", null]) {
      expect(validateSessionsPatchParams({ key: KEY, teamChatDisplay })).toBe(true);
    }
    expect(validateSessionsPatchParams({ key: KEY, teamChatDisplay: "Hide" })).toBe(false);
  });
});
