/**
 * What a harness's running chat reads when no account serves it, from the request's entry on every route: the sentence,
 * its status, and a neutral sentence for a reader who may see no accounts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_POOL_STATES,
  ALL_ROUTES,
  type Chat,
  CLAUDE,
  createHarnessRouteChats,
  OTHER_ACCOUNT,
  POOL_CHATS,
  POOL_STATES,
  type PoolState,
  type Route,
} from "../../../test/helpers/harness-route-chats.js";
import { CHAT_PAYER_UNREAD } from "../../canon/account-pools-unreadable.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { writeHarnessPoolRecord } from "./list-store.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.runtime.js")>()),
  resolvePluginProviders: () => [],
}));

const world = createHarnessRouteChats();
beforeEach(async () => await world.setUp());
afterEach(() => world.tearDown());

const PICKED: Chat = "a coder's chat on a pool picked for it";
/** What somebody from outside reads: whether waiting helps, as the status says too. */
const MAY_PASS = "This chat can't be answered right now. Try again later.";
const STAYS = "This chat can't be answered right now. Please contact the person who runs it.";
const GONE = "This chat's account pool no longer exists, so nothing was sent.";
const statusOn = (route: Route) => (route === "anthropic" || route === "anthropic-any" ? 400 : 404);
const DELETED: Partial<Record<Chat, string>> = {
  [PICKED]: `${GONE} Start a new chat.`,
  "a coder's chat on its harness's pool": `${GONE} Choose another one for Claude Code on Admin, Harnesses.`,
  "an ordinary agent's chat on a harness": `${GONE} Pick another pool for this chat.`,
};
const SAID: Record<Exclude<PoolState, "deleted">, string> = {
  "Chat switched off":
    'Chat is switched off for account pool "Studio": switch it on in the pool\'s Advanced section (Admin, Accounts & Pools), or choose another pool.',
  "harness not allowed":
    'Account pool "Studio" does not allow Claude Code (it allows Codex). Update the pool\'s Allowed harnesses setting or choose another pool.',
  "Allowed harnesses damaged":
    'Account pool "Studio" has an invalid allowed harnesses setting. Update the pool\'s Allowed harnesses setting or choose another pool.',
  "account list damaged":
    'Could not read which accounts are in account pool "Studio", so chats can\'t use it. Open the pool under Admin → Accounts & Pools to repair it and add its accounts again, or choose another pool.',
};

describe.each(ALL_POOL_STATES)("a chat whose pool is in this state: %s", (state) => {
  it.each(POOL_CHATS)("tells the owner of %s why, and the way on", async (kind) => {
    const key = await world.chat(kind);
    POOL_STATES[state]();
    const message = state === "deleted" ? DELETED[kind] : SAID[state];
    for (const route of ALL_ROUTES) {
      expect(await world.ask(key, route), route).toMatchObject({ status: statusOn(route), message });
    }
  });

  it("tells somebody from outside only that the chat can't be answered", async () => {
    const key = await world.chat(PICKED, "outsider");
    POOL_STATES[state]();
    for (const route of ALL_ROUTES) {
      expect(await world.ask(key, route), route).toMatchObject({ status: statusOn(route), message: STAYS });
    }
  });
});

describe("a chat whose pools can't be read", () => {
  it.each([
    ["owner", CHAT_PAYER_UNREAD],
    ["outsider", MAY_PASS],
  ] as const)("is answered with a 503, which may pass, to its %s", async (reader, message) => {
    const key = await world.chat(PICKED, reader);
    world.closePools();
    for (const route of ALL_ROUTES) {
      expect(await world.ask(key, route), route).toMatchObject({ status: 503, message });
    }
  });
});

describe("a chat on a harness whose saved settings are damaged", () => {
  it.each([
    ["owner", "Claude Code's saved settings are damaged. The operator can reset these settings on Admin, Harnesses."],
    ["outsider", STAYS],
  ] as const)("is not told to wait, since only a reset helps: its %s", async (reader, message) => {
    const key = await world.chat("a coder's chat on its harness's pool", reader);
    writeHarnessPoolRecord("claude", { accounts: [], out: "anthropic:a1" as never });
    for (const route of ALL_ROUTES) {
      expect(await world.ask(key, route), route).toMatchObject({ status: statusOn(route), message });
    }
  });
});

describe("a chat whose model's provider is switched off", () => {
  it.each([
    ["owner", "is switched off"],
    ["outsider", STAYS],
  ] as const)("says so, and how to switch it on, only to a reader who may see it: its %s", async (reader, words) => {
    const key = await world.chat(PICKED, reader);
    world.switchAnthropicOff();
    for (const route of ALL_ROUTES) {
      const answer = await world.ask(key, route);
      expect(answer, route).toMatchObject({ status: 403, message: expect.stringContaining(words) });
    }
    expect(world.sent).toEqual([]);
  });
});

describe("a chat whose accounts can't serve the model", () => {
  const POOL_SAYS =
    "No account in this chat's account pool can serve Claude models now. Check that pool on Admin, Accounts & Pools, or choose another model.";
  const LIST_SAYS =
    "No account in this harness's list can serve Claude models now. Ask your main assistant to add one that can, or choose another model.";

  it.each([
    ["owner", POOL_SAYS],
    ["outsider", STAYS],
  ] as const)("names its pool, not the model, to its %s only where they may read it", async (reader, message) => {
    world.changePool({ accountOrder: [OTHER_ACCOUNT] });
    const key = await world.chat(PICKED, reader);
    for (const route of ALL_ROUTES) {
      expect(await world.ask(key, route), route).toMatchObject({ status: statusOn(route), message });
    }
  });

  it.each([
    ["owner", LIST_SAYS],
    ["outsider", STAYS],
  ] as const)("names its harness's own list to its %s only where they may read it", async (reader, message) => {
    const key = await world.chat("a coder's chat on its harness's own list", reader);
    writeHarnessPoolRecord("claude", {
      accounts: [{ profileId: OTHER_ACCOUNT, yes: { at: 1, via: "page", phrase: "pay_per_use" } }],
    });
    world.defaultPool([OTHER_ACCOUNT]);
    for (const route of ALL_ROUTES) {
      expect(await world.ask(key, route), route).toMatchObject({ status: statusOn(route), message });
    }
  });

  it("names the pool on Claude Code's own route too when it can't serve the session's model in an unknown one's place", async () => {
    world.changePool({ accountOrder: [OTHER_ACCOUNT] });
    const key = await world.chat(PICKED);
    holdHarnessSessionKey({
      keyId: key.id,
      sessionKey: "agent:wren:acp:held",
      harness: "claude",
      access: { token: "t", endpoints: {}, models: { main: CLAUDE, provider: "anthropic", served: [] } }, // secret-scan-ok: test fixture
    });
    try {
      expect(await world.ask(key, "anthropic", "not-a-model")).toMatchObject({ status: 400, message: POOL_SAYS });
    } finally {
      resetHarnessSessionKeysForTests();
    }
  });

  it("still calls a model that Arc doesn't know unavailable", async () => {
    const key = await world.chat(PICKED);
    for (const route of ALL_ROUTES) {
      const answer = await world.ask(key, route, "not-a-model");
      expect(answer, route).toMatchObject({ status: 404, message: expect.stringContaining("unavailable") });
      expect(answer.message, route).not.toContain("account pool");
    }
  });
});

describe("a chat set to an account a person named, whose pool is deleted", () => {
  it.each([
    ["owner", DELETED[PICKED]],
    ["outsider", STAYS],
  ] as const)(
    "keeps its refusal on the Responses route, and no sign-in is blamed elsewhere: %s",
    async (reader, message) => {
      const named = {
        providerOverride: "anthropic",
        authProfileOverride: "anthropic:a1",
        authProfileOverrideSource: "user" as const,
      };
      const key = await world.chat(PICKED, reader, named);
      POOL_STATES.deleted();
      for (const route of ALL_ROUTES) {
        const status = route === "responses" ? 403 : statusOn(route);
        expect(await world.ask(key, route), route).toMatchObject({ status, message });
      }
    },
  );
});
