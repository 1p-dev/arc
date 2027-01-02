import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { registerChannelChatOwnerCheck, storedOwnerMarkCounts } from "./inside-session.js";

/** In which chats a stored owner mark counts: by the key, by the row, and by whose direct chat it is. */

const OWNER_PEER = "111";

type Row = Partial<Pick<SessionEntry, "ownerAuthority" | "chatType" | "origin" | "messageOrigin">>;
const MARKED: Row = { ownerAuthority: true };

function counts(sessionKey: string, row: Row | undefined): boolean {
  return storedOwnerMarkCounts(sessionKey, row);
}

afterEach(() => {
  registerChannelChatOwnerCheck(() => false);
});

describe("storedOwnerMarkCounts", () => {
  it.each([
    ["the main chat", "agent:main:main"],
    ["a dashboard chat", "agent:main:aa:0f0f"],
    ["a helper", "agent:main:subagent:helper"],
    ["a coding app's chat", "agent:main:acp:coder"],
    ["a coding harness's chat with an agent", "agent:main:mcp:default:direct:key-1"],
    ["a chat of the HTTP API", "agent:main:openai:0f0f"],
  ])("counts in %s", (_name, sessionKey) => {
    expect(counts(sessionKey, MARKED)).toBe(true);
  });

  it.each([
    ["a group", "agent:main:telegram:group:-100"],
    ["a group's topic", "agent:main:telegram:group:-100:topic:7"],
    ["a channel", "agent:main:slack:channel:c1"],
    ["a contact's direct chat", "agent:main:telegram:default:direct:999"],
    ["a phone caller's lasting chat", "agent:main:telephony:line-1:direct:+447700900132"],
    ["a chat of the voice-call extension", "agent:main:voice:447700900132"],
    ["a direct chat on a channel that isn't loaded", `agent:main:notloaded:default:direct:${OWNER_PEER}`],
    ["a direct chat that names no channel", `agent:main:dm:${OWNER_PEER}`],
    ["a chat another instance opened", "agent:main:a2a:0123456789abcdef"],
  ])("does not count in %s", (_name, sessionKey) => {
    registerChannelChatOwnerCheck((chat) => chat.peerId === OWNER_PEER);
    expect(counts(sessionKey, MARKED)).toBe(false);
  });

  it.each([
    ["chatType", { chatType: "group" }],
    ["origin.chatType", { origin: { chatType: "channel" } }],
  ] as Array<[string, Row]>)("does not count where only the row says it is shared (%s)", (_name, row) => {
    expect(counts("agent:main:acp:binding:discord:default:0f0f", { ...MARKED, ...row })).toBe(false);
  });

  it("does not count in one phone call's chat, by its row", () => {
    const call = "agent:main:voice:3f1d9c2e-8a7b-4c55-9e0a-1b2c3d4e5f60";
    expect(counts(call, { ...MARKED, messageOrigin: "phone" })).toBe(false);
    expect(counts(call, { ...MARKED, messageOrigin: "operator" })).toBe(true);
  });

  it("counts for the owner's own queued message in a group, and never in a chat another instance opened", () => {
    const turn = { ownersQueuedMessage: true };
    expect(storedOwnerMarkCounts("agent:main:telegram:group:-100", MARKED, turn)).toBe(true);
    expect(storedOwnerMarkCounts("agent:main:telegram:group:-100", {}, turn)).toBe(false);
    expect(storedOwnerMarkCounts("agent:main:a2a:0123456789abcdef", MARKED, turn)).toBe(false);
  });

  it("counts in the operator's own direct chat on a channel", () => {
    registerChannelChatOwnerCheck((chat) => chat.peerId === OWNER_PEER);
    expect(counts(`agent:main:telegram:default:direct:${OWNER_PEER}`, { ...MARKED, chatType: "direct" })).toBe(true);
  });

  it("does not count when the check of whose chat it is fails", () => {
    registerChannelChatOwnerCheck(() => {
      throw new Error("the channel's list cannot be read");
    });
    expect(counts(`agent:main:telegram:default:direct:${OWNER_PEER}`, MARKED)).toBe(false);
  });

  it("is false without a mark", () => {
    expect(counts("agent:main:main", undefined)).toBe(false);
    expect(counts("agent:main:main", {})).toBe(false);
  });
});

describe("who reads the mark off a row", () => {
  const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  /** Files that keep, write or refuse by the mark itself. Every other file asks `storedOwnerMarkCounts`. */
  const DIRECT = [
    "agents/agent-harness/open-chat.ts",
    "agents/command/session-store.ts",
    "agents/team-chat/api-turn-tree.ts",
    "agents/tools/policy/inside-session.ts",
    "gateway/platform-caller-session.ts",
    "gateway/platform-caller.ts",
    "gateway/server-methods/agent.ts",
  ];
  /** The same field name on a queued row's author or editor, or on a phone call's own record: not a chat's row. */
  const OTHER_RECORDS = /\b(?:composerAuthor|settingsAuthor|author|editor|a|b|metadata|meta)\??\.ownerAuthority\b/g;

  it("is only the files listed here", () => {
    const readers = fs
      .readdirSync(SRC, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll(path.sep, "/"))
      .filter((file) => file.endsWith(".ts") && !/\.(?:test|test-support|fixture)\.ts$/.test(file))
      .filter((file) => {
        const code = fs
          .readFileSync(path.join(SRC, file), "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "");
        return /\.ownerAuthority\b/.test(code.replace(OTHER_RECORDS, ""));
      });
    expect(readers.toSorted()).toEqual(DIRECT);
  });
});
