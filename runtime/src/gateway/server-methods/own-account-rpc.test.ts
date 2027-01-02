import { beforeEach, describe, expect, it, vi } from "vitest";

const news = vi.hoisted(() => ({
  expectOwnAccount: vi.fn(async () => {}),
  isOnFreeTrialOnly: vi.fn(() => true),
  startOwnAccountTurn: vi.fn(async () => {}),
}));
vi.mock("../../agents/providers/player-one-plan-news.js", () => news);
vi.mock("../../platform/own-account-connected.js", () => news);

import { platformStatusHandlers } from "./platform-status.js";

const CHAT = "agent:main:aa:onboarding";
const device = (scopes: string[]) => ({ connect: { role: "operator", client: { id: "control-ui" }, scopes } });

async function call(params: unknown, client: unknown = device(["operator.admin"])) {
  const respond = vi.fn();
  await (platformStatusHandlers["onboarding.ownAccount"] as (opts: unknown) => Promise<void>)({
    params,
    respond,
    client,
  });
  return respond.mock.calls[0] as [boolean, Record<string, unknown>];
}

describe("onboarding.ownAccount", () => {
  beforeEach(() => vi.clearAllMocks());

  it("names the chat as the window opens, and asks for its message otherwise", async () => {
    expect(await call({ sessionKey: CHAT, opening: true })).toEqual([true, { freeTrial: true }]);
    expect(news.expectOwnAccount).toHaveBeenCalledWith(CHAT);
    expect(news.startOwnAccountTurn).not.toHaveBeenCalled();
    await call({ sessionKey: CHAT });
    expect(news.startOwnAccountTurn).toHaveBeenCalledWith(CHAT);
    expect(news.expectOwnAccount).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a connection that may not add accounts, or for no chat", async () => {
    for (const client of [device(["operator.write"]), null]) {
      expect(await call({ sessionKey: CHAT, opening: true }, client)).toMatchObject([false, { error: "owner_only" }]);
    }
    expect(await call({})).toMatchObject([false, { error: "invalid_request" }]);
    expect(news.expectOwnAccount).not.toHaveBeenCalled();
    expect(news.startOwnAccountTurn).not.toHaveBeenCalled();
  });
});
