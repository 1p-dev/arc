/**
 * Which connected providers may answer with no account left, on the real routing, providers and credential stores in
 * scratch files; only the config is handed in.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { type AccountPoolWrite, DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT } from "../../canon/player-one-plans.js";
import type { PlayerOneConfig } from "../../config/config.js";

const config = vi.hoisted(() => ({ read: (): unknown => ({}) }));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => config.read() as PlayerOneConfig,
}));

const { accountlessAnswerText, accountlessChatProviders } = await import("./accountless-chat-providers.js");

const LOCAL_SERVER = {
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:8000/v1",
  models: [{ id: "small", name: "Small" }],
};

let stateDir = "";

function writePool(id: string, accountOrder: string[], settings: Partial<AccountPoolWrite> = {}): void {
  writeAccountPool({
    id,
    name: id === DEFAULT_ACCOUNT_POOL_ID ? "Default Pool" : id,
    isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
    accountOrder,
    strategy: { kind: "inherit" },
    ...settings,
  });
}

function writeAccounts(profiles: Record<string, unknown>): void {
  const agentDir = path.join(stateDir, "agents", "default", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }));
  clearRuntimeAuthProfileStoreSnapshots();
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "accountless-providers-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
  vi.stubEnv("PLAYER_ONE_AGENT_DIR", path.join(stateDir, "agents", "default", "agent"));
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  writeAccounts({});
  writePool(DEFAULT_ACCOUNT_POOL_ID, []);
  config.read = () => ({});
});

afterEach(() => {
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  vi.unstubAllEnvs();
  clearRuntimeAuthProfileStoreSnapshots();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("accountlessChatProviders", () => {
  it("names a connected Amazon Bedrock on the host's AWS login, and not without that login", () => {
    upsertProvider({ id: "amazon-bedrock", type: "amazon-bedrock", enabled: true, discovery: false }, "operator");
    expect(accountlessChatProviders([])).toEqual([]);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "test-id");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-secret"); // secret-scan-ok -- inert test fixture
    expect(accountlessChatProviders([])).toEqual([{ name: "Amazon Bedrock", hostLogin: "AWS" }]);
    expect(accountlessChatProviders(["amazon-bedrock"])).toEqual([]);
  });

  it("names no provider that only the host's login or an API key in the environment could reach", () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "test-id");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-secret"); // secret-scan-ok -- inert test fixture
    vi.stubEnv("OPENAI_API_KEY", "test-key"); // secret-scan-ok -- inert test fixture
    expect(accountlessChatProviders([])).toEqual([]);
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
    expect(accountlessChatProviders([])).toEqual([]);
  });

  it("names a server on this machine with no bill, and not once only another pool holds it", () => {
    config.read = () => ({ models: { providers: { workshop: LOCAL_SERVER } } });
    expect(accountlessChatProviders([])).toEqual([{ name: "Workshop" }]);
    writePool("studio", ["workshop:config"]);
    expect(accountlessChatProviders([])).toEqual([]);
  });

  it("names none while the Default Pool refuses Arc chats", () => {
    config.read = () => ({ models: { providers: { workshop: LOCAL_SERVER } } });
    writePool(DEFAULT_ACCOUNT_POOL_ID, [], { allowedHarnesses: ["claude"] });
    expect(accountlessChatProviders([])).toEqual([]);
    writePool(DEFAULT_ACCOUNT_POOL_ID, [], { allowedHarnesses: ["arc", "claude"] });
    expect(accountlessChatProviders([])).toEqual([{ name: "Workshop" }]);
    writePool(DEFAULT_ACCOUNT_POOL_ID, [], { allowedHarnesses: null, disabledKinds: { chat: true } });
    expect(accountlessChatProviders([])).toEqual([]);
  });

  it("leaves out a provider that has a stored account", () => {
    config.read = () => ({ models: { providers: { workshop: LOCAL_SERVER } } });
    writeAccounts({ "workshop:a": { type: "api_key", provider: "workshop", key: "test-key" } }); // secret-scan-ok -- inert test fixture
    expect(accountlessChatProviders([])).toEqual([]);
  });

  it("answers none when the config cannot be read", () => {
    config.read = () => {
      throw new Error("unreadable");
    };
    expect(accountlessChatProviders([])).toEqual([]);
  });
});

describe("accountlessAnswerText", () => {
  it("says what bills per use, and nothing for no provider", () => {
    expect(accountlessAnswerText([])).toBeUndefined();
    expect(accountlessAnswerText([{ name: "Google Vertex", hostLogin: "Google Cloud" }, { name: "Ollama" }])).toBe(
      "Google Vertex may still answer on this computer's Google Cloud login, which bills per use; Ollama may still answer without an account",
    );
  });

  it("says what a cloud login bills in the same words as the confirm for removing Player One AI", () => {
    const words = "login, which bills per use";
    expect(accountlessAnswerText([{ name: "Amazon Bedrock", hostLogin: "AWS" }])).toContain(words);
    expect(PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT).toContain(words);
  });
});
