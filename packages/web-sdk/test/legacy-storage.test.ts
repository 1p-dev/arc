/**
 * A site that upgrades from the SDK published before the rename
 * (`@so-very-easy/web-sdk` 0.1.0) keeps its visitors: their id and their
 * conversation were stored under that SDK's prefix, and this one reads them
 * there, moves them under its own and drops the old keys.
 */
import { describe, expect, it } from "vitest";
import { connectAgent, memoryStorage } from "../src/index.js";
import { legacyStorageKey, readStoredItem } from "../src/storage.js";
import { agentMessage, CONTEXT, fakeLink, jsonRpc, LINK, sentMessage } from "./fake-link.js";

const ORIGIN = new URL(LINK).origin;
const OLD_VISITOR_KEY = `easy-web-sdk/v1/visitor/${ORIGIN}`;
const OLD_CONVERSATION_KEY = `easy-web-sdk/v1/conversation//${LINK}`;
const NEW_VISITOR_KEY = `player-one-web-sdk/v1/visitor/${ORIGIN}`;
const NEW_CONVERSATION_KEY = `player-one-web-sdk/v1/conversation//${LINK}`;
const VISITOR = "AbCdEfGhIjKlMnOpQrStUv";

describe("storage written by the SDK before the rename", () => {
  it("maps each key this SDK builds onto the old SDK's, and nothing else", () => {
    expect(legacyStorageKey(NEW_VISITOR_KEY)).toBe(OLD_VISITOR_KEY);
    expect(legacyStorageKey(NEW_CONVERSATION_KEY)).toBe(OLD_CONVERSATION_KEY);
    expect(legacyStorageKey("player-one-web-sdk/v1")).toBeUndefined();
    expect(legacyStorageKey("someone-else/v1/visitor")).toBeUndefined();
  });

  it("keeps the visitor's id and conversation, moved under the new keys", async () => {
    const storage = memoryStorage();
    await storage.setItem(OLD_VISITOR_KEY, VISITOR);
    await storage.setItem(OLD_CONVERSATION_KEY, JSON.stringify({ contextId: CONTEXT }));

    const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("Welcome back."))]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage });
    expect(await agent.conversationId()).toBe(CONTEXT);
    await agent.send("Me again");

    const sent = sentMessage(link.calls[0]!);
    expect(sent.contextId).toBe(CONTEXT);
    expect(sent.metadata?.["player-one.visitor"]).toEqual({ id: VISITOR });
    expect(await storage.getItem(NEW_VISITOR_KEY)).toBe(VISITOR);
    expect(JSON.parse(String(await storage.getItem(NEW_CONVERSATION_KEY)))).toEqual({ contextId: CONTEXT });
    expect(await storage.getItem(OLD_VISITOR_KEY)).toBeNull();
    expect(await storage.getItem(OLD_CONVERSATION_KEY)).toBeNull();
  });

  it("prefers what is already under the new key", async () => {
    const storage = memoryStorage();
    await storage.setItem(OLD_VISITOR_KEY, VISITOR);
    await storage.setItem(NEW_VISITOR_KEY, "ZyXwVuTsRqPoNmLkJiHgFe");
    expect(await readStoredItem(storage, NEW_VISITOR_KEY)).toBe("ZyXwVuTsRqPoNmLkJiHgFe");
    expect(await storage.getItem(OLD_VISITOR_KEY)).toBe(VISITOR);
  });

  it("forgets the old conversation on reset too, so a reset is not undone by the next read", async () => {
    const storage = memoryStorage();
    await storage.setItem(OLD_CONVERSATION_KEY, JSON.stringify({ contextId: CONTEXT }));
    const link = fakeLink([]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage });
    await agent.reset();
    expect(await agent.conversationId()).toBeUndefined();
    expect(await storage.getItem(OLD_CONVERSATION_KEY)).toBeNull();
  });

  it("still answers with the old value when the move cannot be written", async () => {
    const items = new Map([[OLD_VISITOR_KEY, VISITOR]]);
    const readOnly = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: (key: string) => void items.delete(key),
    };
    expect(await readStoredItem(readOnly, NEW_VISITOR_KEY)).toBe(VISITOR);
    // Kept where it was, for the next read to move.
    expect(items.get(OLD_VISITOR_KEY)).toBe(VISITOR);
  });
});
