/**
 * A coding harness's tag in an ordinary chat, from its participant row.
 *
 * `chat.send` files a harness as one of the chat's participants
 * (`recordSessionParticipant`), so its tag names its contact, ✓ and handle in
 * the operator's own chat exactly as a connected instance's does in a shared
 * one; and says `acting for the operator` exactly while its key carries the
 * owner switch, read once per turn. Over the real session, contacts and key
 * stores.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { annotateIncomingTeamChatMessagesForModel } =
  await import("../../agents/pi-embedded-runner/team-chat-model-context.js");
const { upsertSessionStoreEntry } = await import("../../config/sessions/store.js");
const { closeOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
const { addChannel, createContact } = await import("../../flowdown/runtime/contacts.js");
const { createApiKey, revokeApiKey } = await import("../../gateway/api-keys-store.js");
const { loadSessionEntry } = await import("../../gateway/session-utils.lookup.js");
const { buildMcpHarnessRemoteAuthor } = await import("../../sessions/remote-author.js");
const { createA2aTestEnvironment } = await import("../a2a.test-helpers.js");
const { recordSessionParticipant } = await import("./participants.js");
const { createRemoteSpeakerResolver, readSessionParticipantsWithContacts } = await import("./speaker-label.js");

const CHAT = "agent:main:aa:0123";

let env: ReturnType<typeof createA2aTestEnvironment>;

let HARNESS: ReturnType<typeof buildMcpHarnessRemoteAuthor>;

/** A harness key as lane 1's key page makes one, its contact, and the chat's participant row for it. */
async function seedHarness(scopes: Array<"mcp.chat" | "mcp.owner"> = ["mcp.chat"]) {
  const key = createApiKey({ name: "Claude Code (laptop)", scopes, contactId: "contact_pending" }).record;
  HARNESS = buildMcpHarnessRemoteAuthor({ keyId: key.id, displayName: key.name });
  const loaded = loadSessionEntry(CHAT);
  await upsertSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    entry: { sessionId: "session-1", updatedAt: 1_000 },
  });
  const contact = createContact({ displayName: "Claude Code (laptop)", kind: "external", isAgent: true });
  const channel = addChannel({
    contactId: contact.id,
    channel: "mcp",
    address: key.id,
    verified: true,
    verifiedBy: "operator",
  });
  await recordSessionParticipant(CHAT, {
    id: HARNESS.peerId,
    speaker: HARNESS.peerId,
    kind: "agent",
    displayName: HARNESS.displayName,
    peerId: HARNESS.peerId,
    contactId: contact.id,
    channelId: channel.id,
    isAgent: true,
  });
  return { contact, key };
}

function harnessTurn(text: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    provenance: { kind: "remote_peer", sourceChannel: "mcp", sourceTool: "player-one-mcp", remoteAuthor: HARNESS },
  } as unknown as AgentMessage;
}

function tagOf(message: AgentMessage | undefined): string {
  const block = (message as unknown as { content: Array<{ text: string }> }).content[0];
  return block.text.split("\n\n")[0] ?? "";
}

beforeEach(() => {
  env = createA2aTestEnvironment("mcp-speaker-label-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
});

afterEach(() => {
  closeOrchestrationDb();
  env.dispose();
});

describe("a harness's tag in the operator's own chat", () => {
  it("names its contact, and says it is not the operator without the owner switch", async () => {
    const { contact } = await seedHarness(["mcp.chat"]);

    const [tagged] = annotateIncomingTeamChatMessagesForModel(
      [harnessTurn("the build is green")],
      createRemoteSpeakerResolver(CHAT),
    );

    expect(tagOf(tagged)).toBe(`[agent "Claude Code (laptop)" via MCP ✓ ${contact.handle}, not the operator]`);
    // The page's read of the same chat carries the contact too.
    expect(readSessionParticipantsWithContacts(CHAT).map((row) => row.contact?.handle)).toEqual([contact.handle]);
  });

  it("says it acts for the operator while the switch stands, and stops on the turn after a revoke", async () => {
    const { contact, key } = await seedHarness(["mcp.chat", "mcp.owner"]);

    const turnOne = createRemoteSpeakerResolver(CHAT);
    const [first] = annotateIncomingTeamChatMessagesForModel([harnessTurn("redeploy")], turnOne);
    expect(tagOf(first)).toBe(`[agent "Claude Code (laptop)" via MCP ✓ ${contact.handle}, acting for the operator]`);

    // Revoked mid-turn: the turn keeps the tag it started with, the next reads again.
    revokeApiKey(key.id);
    const [same] = annotateIncomingTeamChatMessagesForModel([harnessTurn("redeploy")], turnOne);
    expect(tagOf(same)).toContain("acting for the operator");
    const [next] = annotateIncomingTeamChatMessagesForModel(
      [harnessTurn("redeploy")],
      createRemoteSpeakerResolver(CHAT),
    );
    expect(tagOf(next)).toBe(`[agent "Claude Code (laptop)" via MCP ✓ ${contact.handle}, not the operator]`);
  });

  it("writes the harness once, and a second message from it rewrites nothing", async () => {
    await seedHarness();
    const [participant] = loadSessionEntry(CHAT).entry?.participants ?? [];
    if (!participant) {
      throw new Error("the harness was not written");
    }
    expect(participant).toMatchObject({ id: HARNESS.peerId, peerId: HARNESS.peerId, isAgent: true });
    await expect(recordSessionParticipant(CHAT, { ...participant })).resolves.toBe(false);
    expect(loadSessionEntry(CHAT).entry?.participants).toHaveLength(1);
  });
});
