import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import {
  findLiveContactTrust,
  grantContactTrust,
  readContactTrust,
  readLiveContactTrust,
  revokeContactTrust,
  trustableChannelOf,
} from "./contact-trust.js";
import {
  addChannel,
  agentVerifier,
  createContact,
  createContactList,
  deleteChannel,
  deleteContact,
  getContact,
  mergeContacts,
  OPERATOR_VERIFIER,
  PLATFORM_VERIFIER,
  updateChannel,
  updateContact,
} from "./contacts.js";

const CHAT = "agent:main:aa:chat-one";
const SENDER = { channel: "telegram", accountId: "bot", peerId: "4155550100" };

function person(address = SENDER.peerId, options: { verifiedBy?: string; channel?: string; account?: string } = {}) {
  const contact = createContact({ displayName: "Robin Example", kind: "external" });
  const channel = addChannel({
    contactId: contact.id,
    channel: options.channel ?? "telegram",
    address,
    account: options.account ?? null,
    verified: true,
    verifiedBy: options.verifiedBy ?? OPERATOR_VERIFIER,
  });
  return { contactId: contact.id, channelId: channel.id };
}

function trusted(...args: Parameters<typeof person>) {
  const made = person(...args);
  expect(grantContactTrust({ contactId: made.contactId, messageSessionKey: CHAT }).ok).toBe(true);
  return made;
}

beforeEach(() => setOrchestrationDbPathForTests(":memory:"));
afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

describe("the Trusted switch of a contact card", () => {
  it("knows the person by the channel's own id for them, under the name on their card", () => {
    const { contactId } = trusted();
    expect(findLiveContactTrust(SENDER)).toMatchObject({
      contactId,
      displayName: "Robin Example",
      messageSessionKey: CHAT,
    });
    expect(findLiveContactTrust({ ...SENDER, peerId: "4155550101" })).toBeUndefined();
    expect(findLiveContactTrust({ ...SENDER, channel: "whatsapp" })).toBeUndefined();
  });

  it("is off until it is turned on, and off again at once", () => {
    const { contactId } = person();
    expect(findLiveContactTrust(SENDER)).toBeUndefined();
    grantContactTrust({ contactId, messageSessionKey: CHAT });
    expect(readLiveContactTrust(contactId)).toBeDefined();
    expect(revokeContactTrust(contactId)).toBe(true);
    expect(revokeContactTrust(contactId)).toBe(false);
    expect(findLiveContactTrust(SENDER)).toBeUndefined();
  });

  it.each([
    ["a username", "robin_example", {}],
    ["a group's id", "-1004155550100", {}],
    ["an address an agent verified", SENDER.peerId, { verifiedBy: agentVerifier("main") }],
    ["an address the platform verified", SENDER.peerId, { verifiedBy: PLATFORM_VERIFIER }],
    ["an email address", "robin@example.com", { channel: "email" }],
    ["a phone number", "+14155550100", { channel: "sms" }],
  ])("needs a direct chat the operator verified by its fixed id: not %s", (_name, address, options) => {
    const { contactId } = person(address, options);
    expect(trustableChannelOf(getContact(contactId)!)).toBeUndefined();
    expect(grantContactTrust({ contactId, messageSessionKey: CHAT })).toEqual({
      ok: false,
      error: "no_verified_direct_chat",
    });
  });

  it("is for a person: not an agent's card, nor an operator's", () => {
    const agent = person();
    updateContact(agent.contactId, { isAgent: true });
    expect(grantContactTrust({ contactId: agent.contactId, messageSessionKey: CHAT })).toMatchObject({ ok: false });
    const operator = createContact({ displayName: "Operator", kind: "operator" });
    expect(grantContactTrust({ contactId: operator.id, messageSessionKey: CHAT })).toEqual({
      ok: false,
      error: "not_a_person",
    });
  });

  it.each<[string, (made: { contactId: string; channelId: string }) => unknown]>([
    ["the address is edited", ({ channelId }) => updateChannel(channelId, { address: "4155550199" })],
    ["the row is unverified", ({ channelId }) => updateChannel(channelId, { verified: false })],
    [
      "the address moved and the operator verified the new one",
      ({ channelId }) =>
        updateChannel(channelId, { address: "4155550199", verified: true, verifiedBy: OPERATOR_VERIFIER }),
    ],
    [
      "an agent verified the row again",
      ({ channelId }) => {
        updateChannel(channelId, { verified: false });
        updateChannel(channelId, { verified: true, verifiedBy: agentVerifier("main") });
      },
    ],
    ["the row is deleted", ({ channelId }) => deleteChannel(channelId)],
    ["the contact becomes an agent", ({ contactId }) => updateContact(contactId, { isAgent: true })],
    ["the contact is deleted", ({ contactId }) => deleteContact(contactId)],
  ])("opens nothing once %s", (_name, change) => {
    const made = trusted();
    change(made);
    expect(readLiveContactTrust(made.contactId)).toBeUndefined();
    expect(findLiveContactTrust(SENDER)).toBeUndefined();
    expect(findLiveContactTrust({ ...SENDER, peerId: "4155550199" })).toBeUndefined();
  });

  it("does not pass to the contact it is merged into", async () => {
    const made = trusted();
    const other = createContact({ displayName: "Someone Else", kind: "external" });
    expect((await mergeContacts({ from: made.contactId, into: other.id, by: OPERATOR_VERIFIER })).ok).toBe(true);
    expect(readLiveContactTrust(made.contactId)).toBeUndefined();
    expect(readLiveContactTrust(other.id)).toBeUndefined();
    expect(findLiveContactTrust(SENDER)).toBeUndefined();
  });

  it("holds only on the account its row names", () => {
    trusted(SENDER.peerId, { account: "Bot" });
    expect(findLiveContactTrust(SENDER)).toBeDefined();
    expect(findLiveContactTrust({ ...SENDER, accountId: "other" })).toBeUndefined();
    expect(findLiveContactTrust({ channel: SENDER.channel, peerId: SENDER.peerId })).toBeUndefined();
  });

  it("names nobody when two trusted cards hold the same sender", () => {
    trusted();
    const list = createContactList({ name: "Second list" });
    const twin = createContact({ displayName: "Twin", kind: "external", listId: list.id });
    addChannel({
      contactId: twin.id,
      channel: "telegram",
      address: SENDER.peerId,
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    grantContactTrust({ contactId: twin.id, messageSessionKey: CHAT });
    expect(findLiveContactTrust(SENDER)).toBeUndefined();
  });

  it("keeps one grant per contact, pointed at the chat chosen last", () => {
    const { contactId } = trusted();
    grantContactTrust({ contactId, messageSessionKey: "agent:main:aa:chat-two" });
    expect(readContactTrust(contactId)?.messageSessionKey).toBe("agent:main:aa:chat-two");
  });

  it("clears the grant when its channel is unverified so re-verifying does not turn it back on", () => {
    const { contactId, channelId } = trusted();
    updateChannel(channelId, { verified: false });
    expect(readContactTrust(contactId)).toBeUndefined();
    updateChannel(channelId, { verified: true, verifiedBy: OPERATOR_VERIFIER });
    expect(readLiveContactTrust(contactId)).toBeUndefined();
    expect(findLiveContactTrust(SENDER)).toBeUndefined();
  });
});
