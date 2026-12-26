import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { chatsSetToAccounts } from "./chats-on-accounts.js";
import { parseRouterReplaceChats, routerReplaceChatsLine } from "./router-replace-chats.js";

const VIA = "anthropic:via:cliproxy:a1";
type Row = { sessionKey: string; entry: SessionEntry };
const chat = (sessionKey: string, fields: Partial<SessionEntry>): Row => ({
  sessionKey,
  entry: { sessionId: sessionKey, updatedAt: 1, ...fields },
});
const picked = { authProfileOverride: VIA, authProfileOverrideSource: "user" as const };
const from = (rows: Row[]) => (visit: (row: Row) => void) => rows.forEach((row) => visit(row));

describe("the chats set to a router's accounts", () => {
  it("counts the ones somebody set, and names those no other chat started", () => {
    const chats = chatsSetToAccounts(
      [VIA],
      from([
        chat("agent:main:a", { ...picked, title: "Budget" }),
        chat("agent:main:b", {
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-5@${VIA}`,
          title: "Travel",
        }),
        chat("agent:main:subagent:c", { ...picked, spawnedBy: "agent:main:a" }),
        chat("agent:main:subagent:ended", { ...picked, spawnedBy: "agent:main:a", status: "done" }),
        chat("agent:main:placed", { authProfileOverride: VIA, authProfileOverrideSource: "auto" }),
        chat("agent:main:other", { authProfileOverride: "anthropic:work", authProfileOverrideSource: "user" }),
      ]),
    );
    expect(chats).toEqual({
      total: 3,
      helpers: 1,
      named: [
        { sessionKey: "agent:main:a", title: "Budget" },
        { sessionKey: "agent:main:b", title: "Travel" },
      ],
    });
    expect(routerReplaceChatsLine(chats)).toBe(
      "3 chats are set to them now: “Budget”, “Travel” and 1 started by another chat.",
    );
  });

  it("counts a scheduled job once, by its label, whatever number of its runs is saved", () => {
    const job = { ...picked, label: "Cron: Daily report" };
    const chats = chatsSetToAccounts(
      [VIA],
      from([
        chat("agent:main:cron:job-1", job),
        chat("agent:main:cron:job-1:run:r1", job),
        chat("agent:main:cron:job-1:run:r2", job),
      ]),
    );
    expect(routerReplaceChatsLine(chats)).toBe("1 chat is set to them now: “Cron: Daily report”.");
  });

  it("names a chat with no title as the web app does, never by its session key", () => {
    const chats = chatsSetToAccounts([VIA], from([chat("agent:main:a", picked)]));
    expect(routerReplaceChatsLine(chats)).toBe("1 chat is set to them now: “New Chat”.");
  });

  it("names five and counts the rest", () => {
    const rows = Array.from({ length: 7 }, (_, i) => chat(`agent:main:${i}`, { ...picked, title: `Chat ${i}` }));
    const chats = chatsSetToAccounts([VIA], from(rows));
    expect(chats).toMatchObject({ total: 7, helpers: 0 });
    expect(chats.named).toHaveLength(5);
    expect(routerReplaceChatsLine(chats)).toContain("“Chat 4” and 2 more.");
  });

  it("says so when the chats can't all be read", () => {
    const chats = chatsSetToAccounts([VIA], (visit) => {
      visit(chat("agent:main:a", { ...picked, title: "Budget" }));
      throw new Error("the store can't be read");
    });
    expect(routerReplaceChatsLine(chats)).toBe(
      "1 chat is set to them now: “Budget”. Not all chats could be read, so there may be more.",
    );
  });

  it("says nothing when no chat is set to them", () => {
    expect(routerReplaceChatsLine(chatsSetToAccounts([VIA], from([])))).toBe("");
    expect(routerReplaceChatsLine(parseRouterReplaceChats(undefined))).toBe("");
  });

  it("reads a gateway answer back, dropping what isn't a chat", () => {
    expect(
      parseRouterReplaceChats({ total: 2, helpers: -1, named: [{ sessionKey: "agent:main:a", title: " " }, 7, {}] }),
    ).toEqual({ total: 2, helpers: 0, named: [{ sessionKey: "agent:main:a" }] });
  });
});
