/**
 * Who a chat's conversation with another instance is with, on the chat's own
 * session entry.
 *
 * Against the real session store: the point is that a speaker who has not
 * changed costs no write, that a changed one is one write that replaces the
 * old, and that the addressee a send reads back is exactly what was kept.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexGet, sessionIndexSetKind } from "../../chat-catalog/session-index.js";
import { upsertSessionStoreEntry } from "../../config/sessions/store.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { onSessionParticipantsChanged } from "../../sessions/participant-events.js";
import type { TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { readA2aConversationAddressee, recordA2aConversationParticipant } from "./participants.js";

const CHAT = "agent:wanda:main";
const CONVERSATION = { contextKey: "grant-1:ctx-1", localSessionKey: CHAT };
const RAE: TeamChatRemoteAuthor = {
  kind: "agent",
  displayName: "Rae",
  peerId: "peer-acme",
  avatarRef: "/__avatars__/shared/peer-abc?v=1",
};

let env: A2aTestEnvironment;

async function seedChat(): Promise<void> {
  const loaded = loadSessionEntry(CHAT);
  await upsertSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    entry: { sessionId: "session-1", updatedAt: 1_000 },
  });
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-participants-");
  env.writeAgentsConfig([{ id: "wanda" }]);
});

afterEach(() => {
  env.dispose();
});

describe("the other side of a chat's conversation", () => {
  it("is written once for a new speaker and not again while nothing about them changed", async () => {
    await seedChat();
    expect(readA2aConversationAddressee(CONVERSATION)).toBeUndefined();

    expect(await recordA2aConversationParticipant(CONVERSATION, RAE)).toBe(true);
    expect(await recordA2aConversationParticipant(CONVERSATION, { ...RAE })).toBe(false);

    expect(readA2aConversationAddressee(CONVERSATION)).toEqual(RAE);
    expect(loadSessionEntry(CHAT).entry?.participants).toEqual([{ id: CONVERSATION.contextKey, ...RAE }]);
    // A display fact, and the chat's recency is not one: the entry's own
    // `updatedAt` is untouched.
    expect(loadSessionEntry(CHAT).entry?.updatedAt).toBe(1_000);
  });

  it("replaces the speaker when the name, the kind or the picture changes, one per conversation", async () => {
    await seedChat();
    await recordA2aConversationParticipant(CONVERSATION, RAE);

    expect(await recordA2aConversationParticipant(CONVERSATION, { ...RAE, avatarRef: "/__avatars__/x?v=2" })).toBe(
      true,
    );
    const dana: TeamChatRemoteAuthor = { kind: "human", displayName: "Dana", peerId: "peer-acme" };
    expect(await recordA2aConversationParticipant(CONVERSATION, dana)).toBe(true);
    // Another conversation in the same chat keeps its own.
    const other = { ...CONVERSATION, contextKey: "grant-1:ctx-2" };
    expect(await recordA2aConversationParticipant(other, RAE)).toBe(true);

    expect(readA2aConversationAddressee(CONVERSATION)).toEqual(dana);
    expect(readA2aConversationAddressee(other)).toEqual(RAE);
    expect(loadSessionEntry(CHAT).entry?.participants).toHaveLength(2);
  });

  it("keeps nobody for this instance's own notice, and creates no chat that is not there", async () => {
    await seedChat();
    expect(await recordA2aConversationParticipant(CONVERSATION, { ...RAE, kind: "notice" })).toBe(false);
    expect(loadSessionEntry(CHAT).entry?.participants).toBeUndefined();

    const missing = { contextKey: "grant-1:ctx-9", localSessionKey: "agent:wanda:gone" };
    expect(await recordA2aConversationParticipant(missing, RAE)).toBe(false);
    expect(loadSessionEntry(missing.localSessionKey).entry).toBeUndefined();
  });

  it("carries the speaker's contact, written once, and kept through a directory that could not answer", async () => {
    await seedChat();
    const contact = { contactId: "contact_rae", channelId: "cch_rae", isAgent: true };

    expect(await recordA2aConversationParticipant(CONVERSATION, RAE, contact)).toBe(true);
    expect(await recordA2aConversationParticipant(CONVERSATION, RAE, contact)).toBe(false);
    expect(loadSessionEntry(CHAT).entry?.participants).toEqual([
      { id: CONVERSATION.contextKey, ...RAE, contactId: "contact_rae", channelId: "cch_rae", isAgent: true },
    ]);

    // The same speaker, and the directory failed this time: no write, and the
    // contact stays on the row.
    expect(await recordA2aConversationParticipant(CONVERSATION, RAE)).toBe(false);
    expect(loadSessionEntry(CHAT).entry?.participants?.[0]?.contactId).toBe("contact_rae");

    // A different speaker on the same conversation brings their own, and a
    // failed lookup for them does not inherit Rae's.
    const dana: TeamChatRemoteAuthor = { kind: "human", displayName: "Dana", peerId: "peer-acme" };
    expect(await recordA2aConversationParticipant(CONVERSATION, dana)).toBe(true);
    expect(loadSessionEntry(CHAT).entry?.participants?.[0]?.contactId).toBeUndefined();
    expect(
      await recordA2aConversationParticipant(CONVERSATION, dana, {
        contactId: "contact_dana",
        channelId: "cch_dana",
        isAgent: false,
      }),
    ).toBe(true);
    expect(loadSessionEntry(CHAT).entry?.participants?.[0]).toMatchObject({
      kind: "human",
      contactId: "contact_dana",
      isAgent: false,
    });
  });

  it("keeps a public-link caller a visitor and files what it declared beside it", async () => {
    await seedChat();
    const visitor: TeamChatRemoteAuthor = { kind: "visitor", displayName: "Visitor", peerId: "@open" };
    await recordA2aConversationParticipant(CONVERSATION, visitor, {
      contactId: "contact_v",
      channelId: "cch_v",
      isAgent: true,
    });
    expect(loadSessionEntry(CHAT).entry?.participants?.[0]).toMatchObject({
      kind: "visitor",
      contactId: "contact_v",
      isAgent: true,
    });
  });
});

describe("the chat's room marker and its subscribers", () => {
  // The list row carries `room` and `participantCount`, and an open chat hears
  // `session.participants.changed`; both come from the one participants write,
  // never from a list call counting anything.
  let heard: string[] = [];
  let stop: () => void = () => {};

  beforeEach(() => {
    heard = [];
    stop = onSessionParticipantsChanged(({ sessionKey }) => heard.push(sessionKey));
  });

  afterEach(() => {
    stop();
  });

  async function seedListedChat(): Promise<void> {
    await seedChat();
    // The chat's catalogue row, made with the chat as it is in the product.
    sessionIndexSetKind(CHAT, null);
  }

  it("is shared with one other side, a team with two, and is told once per change", async () => {
    await seedListedChat();
    const before = sessionIndexGet(CHAT);
    expect(before).toMatchObject({ participantCount: 0, room: null });

    await recordA2aConversationParticipant(CONVERSATION, RAE);
    expect(sessionIndexGet(CHAT)).toMatchObject({ participantCount: 1, room: "shared" });
    expect(heard).toEqual([CHAT]);

    // Nothing changed about the speaker: no write, so nothing to tell.
    await recordA2aConversationParticipant(CONVERSATION, { ...RAE });
    expect(heard).toEqual([CHAT]);

    // Somebody else, on another conversation, in the same chat: a team room.
    const betsy: TeamChatRemoteAuthor = { kind: "human", displayName: "Betsy", peerId: "peer-beta" };
    await recordA2aConversationParticipant({ ...CONVERSATION, contextKey: "grant-2:ctx-1" }, betsy);
    expect(sessionIndexGet(CHAT)).toMatchObject({ participantCount: 2, room: "team" });
    expect(heard).toEqual([CHAT, CHAT]);

    // A new speaker on a conversation already counted changes who, not how many.
    await recordA2aConversationParticipant(CONVERSATION, { ...RAE, displayName: "Rae Smith" });
    expect(sessionIndexGet(CHAT)).toMatchObject({ participantCount: 2, room: "team" });
    expect(heard).toEqual([CHAT, CHAT, CHAT]);

    // A display mirror: the chat keeps its place in the list.
    expect(sessionIndexGet(CHAT)?.updatedAt).toBe(before?.updatedAt);
  });

  it("keeps the participant and still tells the chat when the catalogue will not take the count", async () => {
    await seedListedChat();
    const wrote = await recordA2aConversationParticipant(CONVERSATION, RAE, undefined, {
      setParticipantCount: async () => {
        throw new Error("database is locked");
      },
    });
    expect(wrote).toBe(true);
    expect(loadSessionEntry(CHAT).entry?.participants).toHaveLength(1);
    expect(sessionIndexGet(CHAT)).toMatchObject({ participantCount: 0, room: null });
    expect(heard).toEqual([CHAT]);
  });

  it("tells nobody when nothing was written", async () => {
    await seedListedChat();
    await recordA2aConversationParticipant(CONVERSATION, { ...RAE, kind: "notice" });
    await recordA2aConversationParticipant({ contextKey: "grant-1:ctx-9", localSessionKey: "agent:wanda:gone" }, RAE);
    expect(heard).toEqual([]);
  });
});
