/**
 * `team_chat_display`: how the operator's chats draw messages between agents,
 * read and set by any agent on a turn the operator is driving, kept on the
 * operator's card.
 *
 * The complaint behind it: an operator asked their main agent again and again
 * to stop showing the agents' messages, and it could not, because the cards
 * are the platform's to draw. These pin that the agent now has the setting:
 * that it reads and writes, is refused a word it does not know, survives a
 * restart, tells an open chat at once, reaches every agent including a
 * sandboxed one, and never reaches a turn somebody else is driving.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onContactsChanged } from "../../flowdown/runtime/contact-events.js";
import { createContact, getContact, OperatorCardFieldRefusal, updateContact } from "../../flowdown/runtime/contacts.js";
import {
  ensureOperatorCard,
  peekOperatorTeamChatDisplay,
  readOperatorTeamChatDisplay,
} from "../../flowdown/runtime/operator-card.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { JAIL_FLOOR } from "../sandbox/jail-floor.js";
import { applyOwnerOnlyToolPolicy, isOwnerOnlyToolName } from "../tool-policy.js";
import {
  COORDINATOR_TOOLS,
  MAIN_EXTRA_TOOLS,
  SANDBOX_BUILTINS,
  SUPPORT_TOOLS,
  WORKER_TOOLS,
} from "./policy/agent-groups-access.js";
import { createTeamChatDisplayTool, TEAM_CHAT_DISPLAY_TOOL_NAME } from "./team-chat-display.js";

type Result = { details: Record<string, unknown> & { status: string; error?: string } };

async function call(params: Record<string, unknown> = {}) {
  const result = (await createTeamChatDisplayTool().execute("call", params)) as unknown as Result;
  return result.details;
}

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-display-"));
  setOrchestrationDbPathForTests(path.join(dir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("reading and setting the mode", () => {
  it("reads compact on a card nobody has set", async () => {
    expect(peekOperatorTeamChatDisplay()).toBe("compact");
    expect(await call()).toMatchObject({ status: "ok", mode: "compact", default: "compact" });
    expect(ensureOperatorCard().teamChatDisplay).toBeUndefined();
  });

  it("sets show, keeps it stored, answers what it replaced, and transitions between all modes", async () => {
    expect(await call({ mode: "show" })).toMatchObject({ status: "ok", mode: "show", previous: "compact" });
    expect(await call()).toMatchObject({ status: "ok", mode: "show", default: "compact" });
    expect(peekOperatorTeamChatDisplay()).toBe("show");
    expect(getContact(ensureOperatorCard().id)?.teamChatDisplay).toBe("show");
    expect(await call({ mode: "hide" })).toMatchObject({ status: "ok", mode: "hide", previous: "show" });
    expect(await call({ mode: "compact" })).toMatchObject({ status: "ok", mode: "compact", previous: "hide" });
  });

  it("refuses a word it does not know, names the three, and stores nothing", async () => {
    await call({ mode: "show" });
    for (const mode of ["folded", "Compact", " hide", "off"]) {
      const refused = await call({ mode });
      expect(refused, mode).toMatchObject({ status: "error", error: "invalid_display_mode" });
      expect(String(refused.message)).toContain("show, compact, hide");
    }
    expect(readOperatorTeamChatDisplay()).toBe("show");
  });

  it("survives a restart: a stored show or hide is on the card in the store, not in memory", async () => {
    await call({ mode: "show" });
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(path.join(dir, "orchestration.db"));
    expect(await call()).toMatchObject({ mode: "show", default: "compact" });
    expect(peekOperatorTeamChatDisplay()).toBe("show");
  });

  it("tells an open chat at once: the write names the card in contacts.changed", async () => {
    const card = ensureOperatorCard();
    const seen: string[][] = [];
    const stop = onContactsChanged((change) => seen.push([...change.ids]));
    try {
      await call({ mode: "compact" });
    } finally {
      stop();
    }
    expect(seen.flat()).toContain(card.id);
  });
});

describe("the card's field", () => {
  it("belongs to the operator's card only, like its time zone and language", () => {
    const other = createContact({ listId: "list_main", displayName: "Frank", kind: "customer" });
    expect(() => updateContact(other.id, { teamChatDisplay: "hide" })).toThrow(OperatorCardFieldRefusal);
    expect(getContact(other.id)?.teamChatDisplay).toBeUndefined();
  });

  it("clears back to the default (compact) with null, while a stored show stays show", () => {
    const card = ensureOperatorCard();
    updateContact(card.id, { teamChatDisplay: "show" });
    expect(readOperatorTeamChatDisplay()).toBe("show");
    updateContact(card.id, { teamChatDisplay: null });
    expect(readOperatorTeamChatDisplay()).toBe("compact");
  });
});

describe("who can reach it", () => {
  const tool = createTeamChatDisplayTool();

  it("is owner-only, by declaration and by name before any run has built it", () => {
    expect(tool.ownerOnly).toBe(true);
    expect(isOwnerOnlyToolName(TEAM_CHAT_DISPLAY_TOOL_NAME)).toBe(true);
  });

  it("is gone from a turn somebody other than the operator is driving: a stranger, a peer on another instance, a visitor", () => {
    // Every one of those resolves not-owner (`agents/session-owner-authority.ts`):
    // a remote peer is never the owner, a public link has no owner, and a
    // stranger on a channel fails the owner allow-list.
    expect(applyOwnerOnlyToolPolicy([tool as never], false).map((t) => t.name)).toEqual([]);
    expect(applyOwnerOnlyToolPolicy([tool as never], true).map((t) => t.name)).toEqual([TEAM_CHAT_DISPLAY_TOOL_NAME]);
  });

  it("is on every ordinary role's list, the support group's and the jail floor, so the operator can ask any agent", () => {
    for (const [role, list] of Object.entries({
      main: MAIN_EXTRA_TOOLS,
      worker: WORKER_TOOLS,
      coordinator: COORDINATOR_TOOLS,
      support: SUPPORT_TOOLS,
      sandbox: SANDBOX_BUILTINS,
    })) {
      expect(list as readonly string[], role).toContain(TEAM_CHAT_DISPLAY_TOOL_NAME);
    }
    expect(JAIL_FLOOR.has(TEAM_CHAT_DISPLAY_TOOL_NAME)).toBe(true);
  });

  it("works for a sandboxed agent the operator is talking to: the tool holds no agent or chat rule of its own", async () => {
    // A jailed agent's owner turn keeps it (the floor above, owner-only
    // passes for the owner); the call itself is the same call.
    const [kept] = applyOwnerOnlyToolPolicy([tool as never], true);
    const result = (await kept.execute("jailed-call", { mode: "compact" }, undefined, undefined)) as unknown as Result;
    expect(result.details).toMatchObject({ status: "ok", mode: "compact" });
  });
});
