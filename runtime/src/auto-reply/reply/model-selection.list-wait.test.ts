import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProvidersDbPathForTests } from "../../agents/providers/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { createModelSelectionState } from "./model-selection.js";

// The catalogue holds a live-list provider's models only once its list is read; the turn's default thinking level is
// read from it. So the first message waits for the list of the provider it will run on, the chat's own pick included,
// before the catalogue is read: a reasoning model then starts at its level and not at off.
const state = vi.hoisted(() => ({ listThere: false, waits: [] as string[] }));

const REASONING_ROW = {
  provider: "demorouter",
  id: "a6/reasoner",
  name: "a6/reasoner",
  reasoning: true,
  input: ["text", "image"],
};

vi.mock("../../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(async () => [
    { provider: "openai", id: "gpt-4o-mini", name: "GPT-4o mini" },
    ...(state.listThere ? [REASONING_ROW] : []),
  ]),
}));
vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>()),
  waitForProviderList: async (provider: string) => {
    state.waits.push(provider);
    state.listThere = true;
  },
}));

describe("the first message's thinking level on a provider whose list may not be read yet", () => {
  let dir = "";

  beforeEach(() => {
    state.listThere = false;
    state.waits = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "selection-list-wait-"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
  });

  afterEach(() => {
    setProvidersDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = {} as PlayerOneConfig;

  it("takes the level of a reasoning model chosen by a directive, not off", async () => {
    const selection = await createModelSelectionState({
      cfg,
      agentCfg: undefined,
      defaultProvider: "demorouter",
      defaultModel: "a6/reasoner",
      provider: "demorouter",
      model: "a6/reasoner",
      hasModelDirective: true,
    });

    expect(state.waits).toEqual(["demorouter"]);
    await expect(selection.resolveDefaultThinkingLevel()).resolves.toBe("low");
  });

  it("waits for the chat's own pick, not the route's provider", async () => {
    const sessionKey = "agent:main:main";
    const sessionEntry = {
      sessionId: "s-1",
      updatedAt: 1,
      providerOverride: "demorouter",
      modelOverride: "a6/reasoner",
    } as SessionEntry;

    await createModelSelectionState({
      cfg,
      agentCfg: undefined,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      provider: "openai",
      model: "gpt-4o-mini",
      hasModelDirective: false,
    });

    // The pick is checked against the catalogue before anything else reads it; the route's provider is not waited for.
    expect(state.waits).toEqual(["demorouter"]);
  });

  it("stays off for a model the provider's list doesn't hold", async () => {
    const unlisted = await createModelSelectionState({
      cfg,
      agentCfg: undefined,
      defaultProvider: "demorouter",
      defaultModel: "a6/other",
      provider: "demorouter",
      model: "a6/other",
      hasModelDirective: true,
    });
    // The wait ran and the list is there, but it holds no such model: nothing to start from.
    await expect(unlisted.resolveDefaultThinkingLevel()).resolves.toBe("off");
  });
});
