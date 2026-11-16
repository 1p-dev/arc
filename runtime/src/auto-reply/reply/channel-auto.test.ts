import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedRoute } from "../../agents/routing/router.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";

// Frank (2026-11-16): a chat that arrives on a messaging channel asks Auto as a web chat does, on its first message,
// when its route is an Auto pick; Auto's pin serves the turn and the chat is asked once.

const mocks = vi.hoisted(() => ({
  runAutoModel: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("../../agents/auto-model/run.js", () => ({
  runAutoModel: mocks.runAutoModel,
  autoWorkChoices: () => [],
}));
vi.mock("../../agents/auto-model/available.js", () => ({ autoHasRoutableChoice: () => true }));
vi.mock("../../agents/routing/store.js", () => ({ readRoutingTable: () => ({}) }));
vi.mock("../../config/sessions/store.runtime.js", () => ({ upsertSessionStoreEntry: mocks.upsert }));

const { askAutoForChannelTurn } = await import("./channel-auto.js");

const cfg = {} as PlayerOneConfig;
const KEY = "agent:main:telegram:default:direct:42";
const autoPickRoute = {
  primary: { provider: "openai", model: "gpt-4.1-mini" },
  fallbacks: [],
  source: "default",
  autoPick: { models: [] },
} as unknown as ResolvedRoute;

function turn(entry: SessionEntry, store: Record<string, SessionEntry>, extra: Record<string, unknown> = {}) {
  return askAutoForChannelTurn({
    cfg,
    agentId: "main",
    agentDir: "/tmp/agent",
    sessionEntry: entry,
    sessionStore: store,
    sessionKey: KEY,
    storePath: "/tmp/sessions.json",
    route: autoPickRoute,
    routingContext: { agentId: "main", sessionId: KEY, messageChannel: "telegram", surface: "messaging" },
    prompt: "Refactor the billing module",
    runNamesModel: false,
    automated: false,
    ...extra,
  });
}

beforeEach(() => {
  mocks.runAutoModel.mockReset();
  mocks.upsert.mockReset();
  mocks.runAutoModel.mockResolvedValue({
    kind: "chosen",
    key: "openai/gpt-5.2",
    provider: "openai",
    model: "gpt-5.2",
    probability: 0.9,
    ranked: [{ key: "openai/gpt-5.2", probability: 0.9 }],
    decidedBy: "typesafe/jev-1.13.0",
    latencyMs: 120,
  });
});

describe("a channel chat on a route set to Auto pick", () => {
  it("asks Auto once on its first message and pins Auto's choice, which the turn then reads", async () => {
    const entry = { sessionId: "s1", updatedAt: 1 } as SessionEntry;
    const store: Record<string, SessionEntry> = { [KEY]: entry };

    await turn(entry, store);
    expect(mocks.runAutoModel).toHaveBeenCalledTimes(1);
    expect(entry).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-5.2",
      modelInitiatedBy: "auto",
      autoModelAsked: true,
      autoModelChoice: { via: "auto", model: "openai/gpt-5.2" },
    });
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: KEY, entry }));

    await turn(entry, store);
    expect(mocks.runAutoModel).toHaveBeenCalledTimes(1);
  });

  it("does not ask for a sentry's turn, a command, or a channel the operator gave its own model", async () => {
    for (const extra of [{ automated: true }, { prompt: "/status" }, { runNamesModel: true }]) {
      const entry = { sessionId: "s2", updatedAt: 1 } as SessionEntry;
      await turn(entry, { [KEY]: entry }, extra);
      expect(entry).not.toHaveProperty("modelOverride");
      expect(entry).not.toHaveProperty("autoModelAsked");
    }
    expect(mocks.runAutoModel).not.toHaveBeenCalled();
  });

  it("keeps routing's model when Auto cannot answer, and does not ask again", async () => {
    mocks.runAutoModel.mockResolvedValue({ kind: "kept", reason: "failed" });
    const entry = { sessionId: "s3", updatedAt: 1 } as SessionEntry;
    await turn(entry, { [KEY]: entry });
    await turn(entry, { [KEY]: entry });
    expect(mocks.runAutoModel).toHaveBeenCalledTimes(1);
    expect(entry).not.toHaveProperty("modelOverride");
    expect(entry).toMatchObject({ autoModelAsked: true });
  });
});
