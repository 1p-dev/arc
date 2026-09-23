/**
 * A coding harness's tag in an ordinary chat, from its participant row.
 *
 * `chat.send` files a harness as one of the chat's participants
 * (`recordSessionParticipant`), so its tag names its contact, ✓ and handle in
 * the operator's own chat exactly as a connected instance's does in a shared
 * one; and says `acting for the operator` exactly while its key carries the
 * owner switch, read once per turn. Over the real session and contacts stores;
 * the key store's one lookup is doubled, because its scope vocabulary is lane
 * 1's to widen.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const keys = vi.hoisted(() => ({ live: new Map<string, string[]>() }));

vi.mock("../../gateway/api-keys-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/api-keys-store.js")>()),
  resolveLiveApiKeyById: (id: string) => {
    const scopes = keys.live.get(id);
    return scopes ? { id, scopes } : null;
  },
}));

const { annotateIncomingTeamChatMessagesForModel } =
  await import("../../agents/pi-embedded-runner/team-chat-model-context.js");
const { upsertSessionStoreEntry } = await import("../../config/sessions/store.js");
const { closeOrchestrationDb } = await import("../../easy-db/orchestration-store.js");
const { addChannel, createContact } = await import("../../flowdown/runtime/contacts.js");
const { loadSessionEntry } = await import("../../gateway/session-utils.lookup.js");
const { buildMcpHarnessRemoteAuthor } = await import("../../sessions/remote-author.js");
const { createA2aTestEnvironment } = await import("../a2a.test-helpers.js");
const { recordSessionParticipant } = await import("./participants.js");
const { createRemoteSpeakerResolver, readSessionParticipantsWithContacts } = await import("./speaker-label.js");

const CHAT = "agent:main:aa:0123";
const HARNESS = buildMcpHarnessRemoteAuthor({ keyId: "ak_laptop", displayName: "Claude Code (laptop)" });

let env: ReturnType<typeof createA2aTestEnvironment>;

async function seedHarness() {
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
    address: "ak_laptop",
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
  return { contact };
}

function harnessTurn(text: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    provenance: { kind: "remote_peer", sourceChannel: "mcp", sourceTool: "easy-mcp", remoteAuthor: HARNESS },
  } as unknown as AgentMessage;
}

function tagOf(message: AgentMessage | undefined): string {
  const block = (message as unknown as { content: Array<{ text: string }> }).content[0];
  return block.text.split("\n\n")[0] ?? "";
}

beforeEach(() => {
  keys.live.clear();
  env = createA2aTestEnvironment("mcp-speaker-label-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
});

afterEach(() => {
  closeOrchestrationDb();
  env.dispose();
});

describe("a harness's tag in the operator's own chat", () => {
  it("names its contact, and says it is not the operator without the owner switch", async () => {
    const { contact } = await seedHarness();
    keys.live.set("ak_laptop", ["mcp.chat"]);

    const [tagged] = annotateIncomingTeamChatMessagesForModel(
      [harnessTurn("the build is green")],
      createRemoteSpeakerResolver(CHAT),
    );

    expect(tagOf(tagged)).toBe(`[agent "Claude Code (laptop)" via MCP ✓ ${contact.handle}, not the operator]`);
    // The page's read of the same chat carries the contact too.
    expect(readSessionParticipantsWithContacts(CHAT).map((row) => row.contact?.handle)).toEqual([contact.handle]);
  });

  it("says it acts for the operator while the switch stands, and stops on the turn after a revoke", async () => {
    const { contact } = await seedHarness();
    keys.live.set("ak_laptop", ["mcp.chat", "mcp.owner"]);

    const turnOne = createRemoteSpeakerResolver(CHAT);
    const [first] = annotateIncomingTeamChatMessagesForModel([harnessTurn("redeploy")], turnOne);
    expect(tagOf(first)).toBe(`[agent "Claude Code (laptop)" via MCP ✓ ${contact.handle}, acting for the operator]`);

    // Revoked mid-turn: the turn keeps the tag it started with, the next reads again.
    keys.live.delete("ak_laptop");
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
    expect(participant).toMatchObject({ id: "mcp:ak_laptop", peerId: "mcp:ak_laptop", isAgent: true });
    await expect(recordSessionParticipant(CHAT, { ...participant })).resolves.toBe(false);
    expect(loadSessionEntry(CHAT).entry?.participants).toHaveLength(1);
  });
});
