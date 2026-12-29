/**
 * `providers.setEnabled` on a real providers store: the switch is saved for a provider connected by a key, by a sign-in
 * alone or under another spelling of its id, and answers with an error when there is nothing to switch.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readOperatorDisabledProviderIds } from "../../agents/model-selection.js";
import {
  closeProvidersStore,
  readProviders,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import type { GatewayClient } from "./types.js";

const state = vi.hoisted(() => ({ profiles: {} as Record<string, unknown> }));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStore: () => ({ version: 1, profiles: state.profiles }),
}));
vi.mock("../../agents/providers/player-one-plans-own-account.js", () => ({
  removePlayerOnePlansForOwnAccount: vi.fn(async () => ({ status: "no-plans" })),
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));

const { providersHandlers } = await import("./providers.js");

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: "player-one-control-ui",
      displayName: "Player One",
      version: "1",
      platform: "test",
      mode: "ui",
    },
  },
} as unknown as GatewayClient;

async function flip(id: string, enabled: boolean) {
  const respond = vi.fn();
  await providersHandlers["providers.setEnabled"]({
    params: { id, enabled },
    respond: respond as never,
    context: {} as never,
    client: OPERATOR_CLIENT,
    req: { type: "req", id: "1", method: "providers.setEnabled" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { message?: string }?];
}

const isOff = (id: string) => readOperatorDisabledProviderIds().has(id);

describe("providers.setEnabled", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-switch-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    state.profiles = {};
  });
  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("saves the switch for a provider connected only by a sign-in, and leaves no row once it is back on", async () => {
    state.profiles = { "anthropic:default": { type: "oauth", provider: "anthropic" } };
    expect((await flip("anthropic", false))[0]).toBe(true);
    expect(isOff("anthropic")).toBe(true);
    expect((await flip("anthropic", true))[0]).toBe(true);
    expect(isOff("anthropic")).toBe(false);
    expect(readProviders()).toEqual([]);
  });

  it("switches a saved connection both ways and keeps what it holds", async () => {
    upsertProvider(
      { id: "openai", type: "openai", baseUrl: "https://api.openai.com/v1", enabled: true, discovery: false },
      "connect",
    );
    expect((await flip("openai", false))[0]).toBe(true);
    expect(isOff("openai")).toBe(true);
    expect((await flip("openai", true))[0]).toBe(true);
    expect(readProviders()).toMatchObject([{ id: "openai", baseUrl: "https://api.openai.com/v1", enabled: true }]);
  });

  it("switches a row saved under another spelling of the provider", async () => {
    upsertProvider({ id: "kimi-code", type: "kimi", enabled: true, discovery: false }, "connect");
    expect((await flip("kimi", false))[0]).toBe(true);
    expect(isOff("kimi")).toBe(true);
    expect((await flip("kimi", true))[0]).toBe(true);
    expect(isOff("kimi")).toBe(false);
    expect(readProviders()).toHaveLength(1);
  });

  it.each([false, true])(
    "answers with an error and saves nothing for an unknown provider (on: %s)",
    async (enabled) => {
      const [ok, , error] = await flip("no-such-provider", enabled);
      expect(ok).toBe(false);
      expect(error?.message).toContain("nothing was saved");
      expect(readProviders()).toEqual([]);
    },
  );
});
