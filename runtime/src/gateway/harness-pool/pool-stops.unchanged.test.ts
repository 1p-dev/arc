/**
 * Who the endpoint refuses for the state of a harness chat's whole pool, and what that leaves alone. Nothing here reads a
 * new sentence or status, so it holds on the code from before those reasons were given at the endpoint's first check:
 * that check stops no request that an account served before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_POOL_STATES,
  ALL_ROUTES,
  type Chat,
  CHATS,
  createHarnessRouteChats,
  POOL_CHATS,
  POOL_STATES,
} from "../../../test/helpers/harness-route-chats.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.runtime.js")>()),
  resolvePluginProviders: () => [],
}));

const world = createHarnessRouteChats();
beforeEach(async () => await world.setUp());
afterEach(() => world.tearDown());

it.each(Object.keys(CHATS) as Chat[])(
  "sends the request of %s to a provider while an account can serve",
  async (kind) => {
    const key = await world.chat(kind);
    for (const route of ALL_ROUTES) {
      world.sent = [];
      await world.ask(key, route);
      expect(world.sent, route).toHaveLength(1);
    }
  },
);

describe.each(ALL_POOL_STATES)("with its pool in this state: %s", (state) => {
  it.each(POOL_CHATS)("refuses %s on every route, and sends nothing", async (kind) => {
    const key = await world.chat(kind);
    POOL_STATES[state]();
    for (const route of ALL_ROUTES) {
      expect((await world.ask(key, route)).status, route).toBeGreaterThanOrEqual(400);
    }
    expect(world.sent).toEqual([]);
  });

  it("leaves a chat on its harness's own list to its accounts", async () => {
    const key = await world.chat("a coder's chat on its harness's own list");
    POOL_STATES[state]();
    for (const route of ALL_ROUTES) {
      world.sent = [];
      await world.ask(key, route);
      expect(world.sent, route).toHaveLength(1);
    }
  });
});

it("answers a harness's list of models and its token count as before when its pool is deleted", async () => {
  const key = await world.chat("a coder's chat on a pool picked for it");
  POOL_STATES.deleted();
  expect(await world.listModels(key)).toMatchObject({ status: 200, body: { data: [] } });
  expect(await world.countTokens(key)).toMatchObject({
    status: 404,
    message: expect.stringContaining("no connected Anthropic account"),
  });
});

it.each([
  ["deleted", 'Account pool "studio" no longer exists; this API key is blocked.'],
  ["Chat switched off", 'Account pool "studio" has chat disabled.'],
] as const)("keeps the status and sentence of an app's own key on every route: %s", async (state, message) => {
  const key = world.appKey();
  POOL_STATES[state]();
  for (const route of ALL_ROUTES) {
    expect(await world.ask(key, route), route).toMatchObject({ status: 503, message });
  }
});
