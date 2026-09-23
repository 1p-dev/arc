/**
 * Who speaks on the other side of a chat's conversations, one entry per
 * speaker per conversation, on the chat's own session entry.
 *
 * Against the real session store: the point is that a speaker who has not
 * changed costs no write, that a changed one is one write that replaces only
 * their own entry, that two voices on one conversation keep two entries, that
 * a conversation keeps a bounded number, and that an entry written when a
 * conversation kept one speaker still reads as that speaker.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexGet, sessionIndexSetKind } from "../../chat-catalog/session-index.js";
import { upsertSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionParticipant } from "../../config/sessions/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { onSessionParticipantsChanged } from "../../sessions/participant-events.js";
import type { TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import {
  a2aParticipantSpeakerKey,
  MAX_A2A_SPEAKERS_PER_CONVERSATION,
  participantSpeakerKey,
  recordA2aConversationParticipant,
} from "./participants.js";

const CHAT = "agent:wanda:main";
const CONVERSATION = { contextKey: "grant-1:ctx-1", localSessionKey: CHAT };
const RAE = {
  kind: "agent",
  displayName: "Rae",
  peerId: "peer-acme",
  avatarRef: "/__avatars__/shared/peer-abc?v=1",
} satisfies TeamChatRemoteAuthor;
const DANA = { kind: "human", displayName: "Dana", peerId: "peer-acme" } satisfies TeamChatRemoteAuthor;
const RAE_CONTACT = { contactId: "contact_rae", channelId: "cch_rae", isAgent: true };
const DANA_CONTACT = { contactId: "contact_dana", channelId: "cch_dana", isAgent: false };

let env: A2aTestEnvironment;

async function seedChat(participants?: SessionParticipant[]): Promise<void> {
  const loaded = loadSessionEntry(CHAT);
  await upsertSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    entry: { sessionId: "session-1", updatedAt: 1_000, ...(participants ? { participants } : {}) },
  });
}

function stored(): SessionParticipant[] {
  return loadSessionEntry(CHAT).entry?.participants ?? [];
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-participants-");
  env.writeAgentsConfig([{ id: "wanda" }]);
});

afterEach(() => {
  env.dispose();
});

describe("the speakers of a chat's conversations", () => {
  it("is written once for a new speaker and not again while nothing about them changed", async () => {
    await seedChat();

    expect(await recordA2aConversationParticipant(CONVERSATION, RAE)).toBe(true);
    expect(await recordA2aConversationParticipant(CONVERSATION, { ...RAE })).toBe(false);

    expect(stored()).toEqual([{ id: CONVERSATION.contextKey, speaker: "n:agent:Rae", ...RAE }]);
    // A display fact, and the chat's recency is not one: the entry's own
    // `updatedAt` is untouched.
    expect(loadSessionEntry(CHAT).entry?.updatedAt).toBe(1_000);
  });

  it("keeps two voices on one conversation as two entries, each with its own contact, and a third apart", async () => {
    await seedChat();
    expect(await recordA2aConversationParticipant(CONVERSATION, RAE, RAE_CONTACT)).toBe(true);
    expect(await recordA2aConversationParticipant(CONVERSATION, DANA, DANA_CONTACT)).toBe(true);
    // Rae again after Dana: still who she was, so nothing is written.
    expect(await recordA2aConversationParticipant(CONVERSATION, RAE, RAE_CONTACT)).toBe(false);
    // Somebody on another conversation of the same chat.
    const other = { ...CONVERSATION, contextKey: "grant-2:ctx-1" };
    const betsy: TeamChatRemoteAuthor = { kind: "human", displayName: "Betsy", peerId: "peer-beta" };
    expect(
      await recordA2aConversationParticipant(other, betsy, {
        contactId: "contact_betsy",
        channelId: "cch_betsy",
        isAgent: false,
      }),
    ).toBe(true);

    expect(stored().map((row) => [row.id, row.displayName, row.contactId])).toEqual([
      [CONVERSATION.contextKey, "Rae", "contact_rae"],
      [CONVERSATION.contextKey, "Dana", "contact_dana"],
      ["grant-2:ctx-1", "Betsy", "contact_betsy"],
    ]);
  });

  it("replaces only the speaker's own entry when their name, kind or picture changes", async () => {
    await seedChat();
    await recordA2aConversationParticipant(CONVERSATION, RAE, RAE_CONTACT);
    await recordA2aConversationParticipant(CONVERSATION, DANA, DANA_CONTACT);

    const newFace = { ...RAE, avatarRef: "/__avatars__/x?v=2" };
    expect(await recordA2aConversationParticipant(CONVERSATION, newFace, RAE_CONTACT)).toBe(true);
    // Renamed on their side: the same contact, so the same speaker.
    expect(
      await recordA2aConversationParticipant(CONVERSATION, { ...newFace, displayName: "Rae Smith" }, RAE_CONTACT),
    ).toBe(true);

    // Dana untouched; Rae once, last, as she is now.
    expect(stored()).toEqual([
      expect.objectContaining({ displayName: "Dana", contactId: "contact_dana" }),
      expect.objectContaining({ displayName: "Rae Smith", avatarRef: "/__avatars__/x?v=2", contactId: "contact_rae" }),
    ]);
  });

  it("tells speakers apart by the key their contact is filed under while the directory cannot answer", async () => {
    await seedChat();
    const subjectKey = a2aParticipantSpeakerKey({
      channel: "a2a",
      peerId: "peer-acme",
      grant: {} as never,
      kind: "human",
      claimedName: "Operator",
      subjectId: "subject-one",
      signedRequest: true,
    });
    const otherKey = a2aParticipantSpeakerKey({
      channel: "a2a",
      peerId: "peer-acme",
      grant: {} as never,
      kind: "human",
      claimedName: "Operator",
      subjectId: "subject-two",
      signedRequest: true,
    });
    expect(subjectKey).toMatch(/^s:[0-9a-f]{16}$/);
    // The subject id itself is never kept.
    expect(subjectKey).not.toContain("subject-one");
    const operator: TeamChatRemoteAuthor = { kind: "human", displayName: "Remote Operator", peerId: "peer-acme" };

    await recordA2aConversationParticipant(CONVERSATION, operator, DANA_CONTACT, { speakerKey: subjectKey });
    // The same person, and the directory failed this time: no write, and the contact stays on the entry.
    expect(await recordA2aConversationParticipant(CONVERSATION, operator, undefined, { speakerKey: subjectKey })).toBe(
      false,
    );
    // Renamed with the directory down: still them, still their contact.
    expect(
      await recordA2aConversationParticipant(CONVERSATION, { ...operator, displayName: "Dana" }, undefined, {
        speakerKey: subjectKey,
      }),
    ).toBe(true);
    // Another person with the same name on the same connection: a second entry, never the first's contact.
    expect(await recordA2aConversationParticipant(CONVERSATION, operator, undefined, { speakerKey: otherKey })).toBe(
      true,
    );

    expect(stored()).toEqual([
      expect.objectContaining({ speaker: subjectKey, displayName: "Dana", contactId: "contact_dana" }),
      expect.objectContaining({ speaker: otherKey, displayName: "Remote Operator" }),
    ]);
    expect(stored()[1]).not.toHaveProperty("contactId");
  });

  it(`keeps at most ${MAX_A2A_SPEAKERS_PER_CONVERSATION} speakers per conversation, dropping the one written longest ago`, async () => {
    await seedChat();
    const other = { ...CONVERSATION, contextKey: "grant-2:ctx-1" };
    await recordA2aConversationParticipant(other, DANA);
    const speaker = (index: number): TeamChatRemoteAuthor => ({
      kind: "human",
      displayName: `Person ${index}`,
      peerId: "peer-acme",
    });
    for (let index = 0; index <= MAX_A2A_SPEAKERS_PER_CONVERSATION; index += 1) {
      expect(await recordA2aConversationParticipant(CONVERSATION, speaker(index))).toBe(true);
    }

    const names = () =>
      stored()
        .filter((row) => row.id === CONVERSATION.contextKey)
        .map((row) => row.displayName);
    expect(names()).toHaveLength(MAX_A2A_SPEAKERS_PER_CONVERSATION);
    expect(names()[0]).toBe("Person 1");
    expect(names().at(-1)).toBe(`Person ${MAX_A2A_SPEAKERS_PER_CONVERSATION}`);
    // The other conversation's speaker is not this conversation's to evict.
    expect(stored().filter((row) => row.id === other.contextKey)).toHaveLength(1);

    // Person 0 speaks again: written back, and the next oldest goes.
    expect(await recordA2aConversationParticipant(CONVERSATION, speaker(0))).toBe(true);
    expect(names()).toHaveLength(MAX_A2A_SPEAKERS_PER_CONVERSATION);
    expect(names()[0]).toBe("Person 2");
    expect(names().at(-1)).toBe("Person 0");
  });

  it("reads an entry from when a conversation kept one speaker as that speaker", async () => {
    // As written before speaker keys: no `speaker`, one per conversation.
    const legacy: SessionParticipant = { id: CONVERSATION.contextKey, ...RAE, ...RAE_CONTACT };
    await seedChat([legacy]);
    expect(participantSpeakerKey(legacy)).toBe("n:agent:Rae");

    // Rae again, now with the key her contact is filed under: the same speaker.
    // One write gives the entry its key, and there is still one entry.
    const raeKey = "s:0123456789abcdef";
    expect(await recordA2aConversationParticipant(CONVERSATION, RAE, RAE_CONTACT, { speakerKey: raeKey })).toBe(true);
    expect(stored()).toEqual([{ ...legacy, speaker: raeKey }]);
    expect(await recordA2aConversationParticipant(CONVERSATION, RAE, RAE_CONTACT, { speakerKey: raeKey })).toBe(false);

    // A legacy entry with no contact matches by kind and name alone, even when
    // the speaker now arrives with a subject key and a contact, and a speaker it
    // is not is added beside it rather than replacing it.
    await seedChat([{ id: CONVERSATION.contextKey, ...DANA }]);
    expect(await recordA2aConversationParticipant(CONVERSATION, RAE, RAE_CONTACT)).toBe(true);
    const danaKey = "s:fedcba9876543210";
    expect(await recordA2aConversationParticipant(CONVERSATION, DANA, DANA_CONTACT, { speakerKey: danaKey })).toBe(
      true,
    );
    expect(stored().map((row) => [row.displayName, row.contactId, row.speaker])).toEqual([
      ["Rae", "contact_rae", "n:agent:Rae"],
      ["Dana", "contact_dana", danaKey],
    ]);
  });

  it("keeps nobody for this instance's own notice, and creates no chat that is not there", async () => {
    await seedChat();
    expect(await recordA2aConversationParticipant(CONVERSATION, { ...RAE, kind: "notice" })).toBe(false);
    expect(loadSessionEntry(CHAT).entry?.participants).toBeUndefined();

    const missing = { contextKey: "grant-1:ctx-9", localSessionKey: "agent:wanda:gone" };
    expect(await recordA2aConversationParticipant(missing, RAE)).toBe(false);
    expect(loadSessionEntry(missing.localSessionKey).entry).toBeUndefined();
  });

  it("keeps a public-link caller a visitor and files what it declared beside it", async () => {
    await seedChat();
    const visitor: TeamChatRemoteAuthor = { kind: "visitor", displayName: "Visitor", peerId: "@open" };
    const speakerKey = a2aParticipantSpeakerKey({ channel: "open-link", grant: {} as never, visitorId: "v-digest" });
    expect(speakerKey).toMatch(/^v:[0-9a-f]{16}$/);
    await recordA2aConversationParticipant(
      CONVERSATION,
      visitor,
      { contactId: "contact_v", channelId: "cch_v", isAgent: true },
      speakerKey ? { speakerKey } : undefined,
    );
    expect(stored()[0]).toMatchObject({ kind: "visitor", speaker: speakerKey, contactId: "contact_v", isAgent: true });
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

  it("counts other sides, not speakers: shared with one, a team with two, and is told once per change", async () => {
    await seedListedChat();
    const before = sessionIndexGet(CHAT);
    expect(before).toMatchObject({ participantCount: 0, room: null });

    await recordA2aConversationParticipant(CONVERSATION, RAE);
    expect(sessionIndexGet(CHAT)).toMatchObject({ participantCount: 1, room: "shared" });
    expect(heard).toEqual([CHAT]);

    // Nothing changed about the speaker: no write, so nothing to tell.
    await recordA2aConversationParticipant(CONVERSATION, { ...RAE });
    expect(heard).toEqual([CHAT]);

    // Their operator speaks in the same conversation: a second speaker, told
    // once, and still ONE other side, so still shared and not a team room.
    await recordA2aConversationParticipant(CONVERSATION, DANA);
    expect(sessionIndexGet(CHAT)).toMatchObject({ participantCount: 1, room: "shared" });
    expect(heard).toEqual([CHAT, CHAT]);

    // Somebody else, on another conversation, in the same chat: a team room.
    const betsy: TeamChatRemoteAuthor = { kind: "human", displayName: "Betsy", peerId: "peer-beta" };
    await recordA2aConversationParticipant({ ...CONVERSATION, contextKey: "grant-2:ctx-1" }, betsy);
    expect(sessionIndexGet(CHAT)).toMatchObject({ participantCount: 2, room: "team" });
    expect(heard).toEqual([CHAT, CHAT, CHAT]);

    // A new speaker on a conversation already counted changes who, not how many.
    await recordA2aConversationParticipant(CONVERSATION, { ...RAE, displayName: "Rae Smith" });
    expect(sessionIndexGet(CHAT)).toMatchObject({ participantCount: 2, room: "team" });
    expect(heard).toEqual([CHAT, CHAT, CHAT, CHAT]);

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
