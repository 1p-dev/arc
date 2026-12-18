import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import { setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { clearMigratedModelRefs, writeMigratedModelRefs } from "../../agents/routing/migration-redirects.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { curatedSuccessor } from "../../catalog/curated-models.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { routingHandlers } from "./routing.js";

/**
 * `routing.test` for a chat with a stored pin: the `pin` block says what the chat's next turn runs, after the same
 * migrated and superseded redirects the turn applies first, while `route` stays the router's own answer. A real turn
 * on mai (18 Dec 2026) moved a pin on a superseded Sonnet to its successor while this call reported only the
 * route's model. The stored row must not change: the preview runs on a copy and writes nothing.
 */

const chats = vi.hoisted(() => new Map<string, Partial<SessionEntry>>());
const loadModelCatalog = vi.hoisted(() => vi.fn());
const storeWrites = vi.hoisted(() => vi.fn());

vi.mock("../../agents/model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args) };
});

vi.mock("../session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionEntry: (sessionKey: string) => ({ entry: chats.get(sessionKey) }),
}));

vi.mock("../../config/sessions/store.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  updateSessionStoreEntry: (...args: unknown[]) => storeWrites(...args),
}));

type PinAnswer = {
  route: { primary?: { provider: string; model: string } };
  chosenBy: unknown;
  pin?: { model: string; supersededFrom?: string; migratedFrom?: string; chosenBy: unknown };
};

const CHAT_KEY = "agent:main:aa:pin-chat";
// Read from the catalogue, so a later move changes the map, not this file.
const OLD_OPUS = "claude-opus-5";
const NEW_OPUS = curatedSuccessor("anthropic", OLD_OPUS)!;

async function ask(context: Record<string, unknown>): Promise<PinAnswer> {
  const respond = vi.fn();
  await routingHandlers["routing.test"]({
    params: { context },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method: "routing.test" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as [boolean, unknown?];
  expect(ok).toBe(true);
  return payload as PinAnswer;
}

function chat(entry: Partial<SessionEntry>): Partial<SessionEntry> {
  const stored = { sessionId: "s1", updatedAt: 1, ...entry };
  chats.set(CHAT_KEY, stored);
  return stored;
}

describe("routing.test's pin block", () => {
  let root: string;
  const prev = { state: process.env.PLAYER_ONE_STATE_DIR, agent: process.env.PLAYER_ONE_AGENT_DIR };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-pin-preview-"));
    process.env.PLAYER_ONE_STATE_DIR = root;
    process.env.PLAYER_ONE_AGENT_DIR = path.join(root, "agent");
    fs.mkdirSync(process.env.PLAYER_ONE_AGENT_DIR, { recursive: true });
    clearRuntimeAuthProfileStoreSnapshots();
    chats.clear();
    storeWrites.mockReset();
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    clearMigratedModelRefs();
    flushRouterCaches();
    loadModelCatalog.mockReset();
    loadModelCatalog.mockResolvedValue([]);
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    for (const [name, value] of [
      ["PLAYER_ONE_STATE_DIR", prev.state],
      ["PLAYER_ONE_AGENT_DIR", prev.agent],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names the successor a turn runs for a pin on a superseded model, and leaves the stored row alone", async () => {
    const stored = chat({ providerOverride: "anthropic", modelOverride: OLD_OPUS });
    const answer = await ask({ chatSessionKey: CHAT_KEY });
    expect(answer.pin).toEqual({
      model: `anthropic/${NEW_OPUS}`,
      supersededFrom: `anthropic/${OLD_OPUS}`,
      chosenBy: { by: "you" },
    });
    expect(stored).toMatchObject({ providerOverride: "anthropic", modelOverride: OLD_OPUS });
    expect(storeWrites).not.toHaveBeenCalled();
  });

  it("keeps the pin's actor in chosenBy", async () => {
    chat({ modelOverride: `anthropic/${OLD_OPUS}`, modelInitiatedBy: "agent" });
    const answer = await ask({ chatSessionKey: CHAT_KEY });
    expect(answer.pin).toMatchObject({ model: `anthropic/${NEW_OPUS}`, chosenBy: { by: "agent" } });
  });

  it("reports a current pin as stored, with nothing moved", async () => {
    chat({ providerOverride: "anthropic", modelOverride: NEW_OPUS });
    const answer = await ask({ chatSessionKey: CHAT_KEY });
    expect(answer.pin).toEqual({ model: `anthropic/${NEW_OPUS}`, chosenBy: { by: "you" } });
  });

  it("names a migrated pin's new ref with migratedFrom, and no supersededFrom when the new ref is current", async () => {
    writeMigratedModelRefs({ [`cliproxy/${NEW_OPUS}`]: `anthropic/${NEW_OPUS}` });
    const stored = chat({ providerOverride: "cliproxy", modelOverride: NEW_OPUS });
    const answer = await ask({ chatSessionKey: CHAT_KEY });
    expect(answer.pin).toEqual({
      model: `anthropic/${NEW_OPUS}`,
      migratedFrom: `cliproxy/${NEW_OPUS}`,
      chosenBy: { by: "you" },
    });
    expect(stored).toMatchObject({ providerOverride: "cliproxy", modelOverride: NEW_OPUS });
    expect(storeWrites).not.toHaveBeenCalled();
  });

  it("reports a pin on a model the catalogue has never heard of as stored, moving nothing", async () => {
    chat({ providerOverride: "anthropic", modelOverride: "claude-not-a-model-9" });
    const answer = await ask({ chatSessionKey: CHAT_KEY });
    expect(answer.pin).toEqual({ model: "anthropic/claude-not-a-model-9", chosenBy: { by: "you" } });
  });

  it("has no pin block for a chat that follows routing, and the route keeps its own answer either way", async () => {
    chat({});
    const unpinned = await ask({ chatSessionKey: CHAT_KEY });
    expect(unpinned.pin).toBeUndefined();
    chat({ providerOverride: "anthropic", modelOverride: OLD_OPUS });
    const pinned = await ask({ chatSessionKey: CHAT_KEY });
    expect(pinned.route).toEqual(unpinned.route);
    expect(pinned.chosenBy).toEqual(unpinned.chosenBy);
  });

  it("has no pin block for a harness chat, whose model the turn's reconcile leaves alone", async () => {
    chat({ providerOverride: "anthropic", modelOverride: OLD_OPUS, acp: {} as SessionEntry["acp"] });
    const answer = await ask({ chatSessionKey: CHAT_KEY });
    expect(answer.pin).toBeUndefined();
  });
});
