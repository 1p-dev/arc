/**
 * A remote speaker's tag names their contact as it is NOW, read once per turn.
 *
 * Over the real session store and the real contacts store: the participant row
 * says which contact a speaker is, the contact says what they are called, and a
 * rename made between two turns shows on the next one.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { annotateIncomingTeamChatMessagesForModel } from "../../agents/pi-embedded-runner/team-chat-model-context.js";
import { upsertSessionStoreEntry } from "../../config/sessions/store.js";
import { addChannel, createContact, updateChannel, updateContact } from "../../flowdown/runtime/contacts.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { closeOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import type { TeamChatRemoteAuthor } from "../../sessions/remote-author.js";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { a2aConversationRef } from "./hosted-session-key.js";
import { recordA2aConversationParticipant } from "./participants.js";
import { createRemoteSpeakerResolver, readSessionParticipantsWithContacts } from "./speaker-label.js";

const CHAT = "agent:wanda:a2a:0123456789abcdef";
const CONVERSATION = { contextKey: "grant-1:ctx-1", localSessionKey: CHAT };
const RAE = { kind: "agent", displayName: "Rae", peerId: "peer-acme" } satisfies TeamChatRemoteAuthor;
const DANA = { kind: "human", displayName: "Dana", peerId: "peer-acme" } satisfies TeamChatRemoteAuthor;

let env: A2aTestEnvironment;

async function seedChat(): Promise<void> {
  const loaded = loadSessionEntry(CHAT);
  await upsertSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    entry: { sessionId: "session-1", updatedAt: 1_000 },
  });
}

/** Rae as the ingress files her: a contact, a verified channel, and the chat's participant row. */
async function seedRae() {
  await seedChat();
  const contact = createContact({ displayName: "Rae (of acme)", kind: "external", isAgent: true });
  const channel = addChannel({
    contactId: contact.id,
    channel: "a2a",
    address: "key-1/subject",
    verified: true,
    verifiedBy: "platform",
  });
  await recordA2aConversationParticipant(CONVERSATION, RAE, {
    contactId: contact.id,
    channelId: channel.id,
    isAgent: true,
  });
  return { contact, channel };
}

function peerTurn(text: string, remoteAuthor: TeamChatRemoteAuthor): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    provenance: { kind: "remote_peer", sourceChannel: "a2a", remoteAuthor },
  } as unknown as AgentMessage;
}

function tagOf(message: AgentMessage | undefined): string {
  const block = (message as unknown as { content: Array<{ text: string }> }).content[0];
  return block.text.split("\n\n")[0] ?? "";
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-speaker-label-");
  env.writeAgentsConfig([{ id: "wanda" }]);
});

afterEach(() => {
  closeOrchestrationDb();
  env.dispose();
});

describe("a remote speaker's tag", () => {
  it("names the contact with its handle and ✓, and a rename between turns shows on the next", async () => {
    const { contact, channel } = await seedRae();

    const firstTurn = createRemoteSpeakerResolver(CHAT);
    const turnOne = annotateIncomingTeamChatMessagesForModel([peerTurn("hello", RAE)], firstTurn);
    expect(tagOf(turnOne[0])).toBe(`[remote agent "Rae (of acme)" ✓ ${contact.handle}]`);

    // Renamed, and the channel's check withdrawn, while the turn is running:
    // the turn keeps the tag it started with, byte for byte.
    updateContact(contact.id, { displayName: "Rae from Acme support" });
    updateChannel(channel.id, { verified: false, verifiedBy: "operator" });
    const sameTurn = annotateIncomingTeamChatMessagesForModel([peerTurn("hello", RAE)], firstTurn);
    expect(tagOf(sameTurn[0])).toBe(`[remote agent "Rae (of acme)" ✓ ${contact.handle}]`);

    // The next turn reads again.
    const nextTurn = annotateIncomingTeamChatMessagesForModel(
      [peerTurn("hello", RAE)],
      createRemoteSpeakerResolver(CHAT),
    );
    expect(tagOf(nextTurn[0])).toBe(`[remote agent "Rae from Acme support" ${contact.handle}]`);
  });

  it("gives each voice on one conversation its own tag, handle and ✓, whoever spoke last", async () => {
    const { contact: rae } = await seedRae();
    // Their operator speaks in the SAME conversation after Rae: a contact of
    // her own, on a channel nobody verified.
    const dana = createContact({ displayName: "Dana (of acme)", kind: "external", isAgent: false });
    const danaChannel = addChannel({ contactId: dana.id, channel: "a2a", address: "key-1/dana" });
    await recordA2aConversationParticipant(CONVERSATION, DANA, {
      contactId: dana.id,
      channelId: danaChannel.id,
      isAgent: false,
    });

    const annotated = annotateIncomingTeamChatMessagesForModel(
      [peerTurn("first", RAE), peerTurn("second", DANA), peerTurn("third", RAE)],
      createRemoteSpeakerResolver(CHAT),
    );
    expect(annotated.map(tagOf)).toEqual([
      `[remote agent "Rae (of acme)" ✓ ${rae.handle}]`,
      `[remote person "Dana (of acme)" ${dana.handle}]`,
      `[remote agent "Rae (of acme)" ✓ ${rae.handle}]`,
    ]);
    // And the page's read carries both.
    expect(readSessionParticipantsWithContacts(CHAT).map((row) => row.contact?.handle)).toEqual([
      rae.handle,
      dana.handle,
    ]);
  });

  it("names nobody when one author block matches two different contacts, and reads an old entry as its speaker", async () => {
    // As written when a conversation kept one speaker: no speaker key.
    const rae = createContact({ displayName: "Rae (of acme)", kind: "external", isAgent: true });
    const loaded = loadSessionEntry(CHAT);
    await upsertSessionStoreEntry({
      storePath: loaded.storePath,
      sessionKey: loaded.canonicalKey,
      entry: {
        sessionId: "session-1",
        updatedAt: 1_000,
        participants: [{ id: CONVERSATION.contextKey, ...RAE, contactId: rae.id, isAgent: true }],
      },
    });
    expect(createRemoteSpeakerResolver(CHAT)(RAE)?.handle).toBe(rae.handle);

    // A second speaker on the same connection arrived with the same kind and
    // name and is somebody else: the row cannot say which, so no handle.
    const namesake = createContact({ displayName: "Another Rae", kind: "external", isAgent: true });
    await recordA2aConversationParticipant(
      { ...CONVERSATION, contextKey: "grant-1:ctx-2" },
      RAE,
      { contactId: namesake.id, channelId: "cch_other", isAgent: true },
      { speakerKey: "s:00000000000000ff" },
    );
    const resolve = createRemoteSpeakerResolver(CHAT);
    expect(resolve(RAE)).toBeUndefined();
    // A row that says its conversation still finds its own.
    expect(resolve(RAE, a2aConversationRef("grant-1:ctx-2"))?.handle).toBe(namesake.handle);
  });

  // Two people on one connection who arrive with the same kind and name: the
  // author blocks alone cannot tell them apart, so a row that names the contact
  // that wrote it is resolved by that contact, and each keeps their own handle
  // and ✓. A row from before rows carried a contact still gets the plain name.
  it("gives two same-named people on one connection each their own handle and ✓, by the row's own contact", async () => {
    await seedChat();
    const SAM = { kind: "human", displayName: "Sam", peerId: "peer-acme" } satisfies TeamChatRemoteAuthor;
    const first = createContact({ displayName: "Sam Ortiz (of acme)", kind: "external", isAgent: false });
    const firstChannel = addChannel({
      contactId: first.id,
      channel: "a2a",
      address: "key-1/sam-ortiz",
      verified: true,
      verifiedBy: "platform",
    });
    const second = createContact({ displayName: "Sam Lee (of acme)", kind: "external", isAgent: false });
    const secondChannel = addChannel({
      contactId: second.id,
      channel: "a2a",
      address: "key-1/sam-lee",
      verified: true,
      verifiedBy: "platform",
    });
    // One conversation, two speakers, told apart by their speaker keys.
    await recordA2aConversationParticipant(
      CONVERSATION,
      SAM,
      { contactId: first.id, channelId: firstChannel.id, isAgent: false },
      { speakerKey: "s:00000000000000a1" },
    );
    await recordA2aConversationParticipant(
      CONVERSATION,
      SAM,
      { contactId: second.id, channelId: secondChannel.id, isAgent: false },
      { speakerKey: "s:00000000000000b2" },
    );

    const annotated = annotateIncomingTeamChatMessagesForModel(
      [
        peerTurn("from the first", { ...SAM, contactId: first.id }),
        peerTurn("from the second", { ...SAM, contactId: second.id }),
        peerTurn("from before rows carried a contact", SAM),
      ],
      createRemoteSpeakerResolver(CHAT),
    );
    expect(annotated.map(tagOf)).toEqual([
      `[remote person "Sam Ortiz (of acme)" ✓ ${first.handle}]`,
      `[remote person "Sam Lee (of acme)" ✓ ${second.handle}]`,
      '[remote person "Sam"]',
    ]);
    // A contact the row names that the chat has no participant for is not
    // trusted on the row's word: it falls back to today's matching.
    expect(createRemoteSpeakerResolver(CHAT)({ ...SAM, contactId: "contact_elsewhere" })).toBeUndefined();
  });

  it("falls back to the stored name with no handle for a speaker with no contact", async () => {
    await seedRae();
    // Dana spoke on a row written before contacts, or while the directory
    // could not answer: no contact id for her anywhere.
    const other = { ...CONVERSATION, contextKey: "grant-1:ctx-2" };
    await recordA2aConversationParticipant(other, DANA);
    const resolve = createRemoteSpeakerResolver(CHAT);
    expect(resolve(DANA)).toBeUndefined();
    const annotated = annotateIncomingTeamChatMessagesForModel([peerTurn("hi", DANA)], resolve);
    expect(tagOf(annotated[0])).toBe('[remote person "Dana"]');
    // And nobody at all for a chat with no entry.
    expect(createRemoteSpeakerResolver("agent:wanda:a2a:ffffffffffffffff")(RAE)).toBeUndefined();
    expect(createRemoteSpeakerResolver(undefined)(RAE)).toBeUndefined();
  });

  it("names the recipient of the agent's own send only on the conversation the send went to", async () => {
    const { contact } = await seedRae();
    const resolve = createRemoteSpeakerResolver(CHAT);
    expect(resolve(RAE, a2aConversationRef(CONVERSATION.contextKey))?.handle).toBe(contact.handle);
    // The same speaker named on a conversation she is not the participant of: no handle, never a guess.
    expect(resolve(RAE, a2aConversationRef("grant-1:ctx-2"))).toBeUndefined();
    // Without a conversation, the author alone decides, as for an incoming row.
    expect(resolve(RAE)?.handle).toBe(contact.handle);
  });

  it("gives the chat's participants their contact's handle, name and trust bit at read time", async () => {
    const { contact } = await seedRae();
    updateContact(contact.id, { displayName: "Rae (renamed)" });
    const [participant] = readSessionParticipantsWithContacts(CHAT);
    expect(participant?.contact).toEqual({
      handle: contact.handle,
      displayName: "Rae (renamed)",
      isAgent: true,
      verified: true,
    });
  });
});
