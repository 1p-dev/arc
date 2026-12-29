import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
  type AuthProfileStore,
} from "../../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { maybeHandleModelDirectiveInfo } from "./directive-handling.model.js";
import { parseInlineDirectives } from "./directive-handling.parse.js";

const CATALOG = [
  { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  { provider: "openai", id: "gpt-5.4", name: "GPT-5.4" },
];

let agentDir = "";
let cfg: PlayerOneConfig;

beforeEach(() => {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-status-auth-visibility-agent-"));
  cfg = {
    commands: { text: true },
    agents: { defaults: {}, list: [{ id: "main", default: true, agentDir }] },
  } as unknown as PlayerOneConfig;
  const future = Date.now() + 7_200_000;
  const store: AuthProfileStore = {
    version: 1,
    lastGood: { anthropic: "anthropic:oauth-b" },
    profiles: {
      "anthropic:oauth-a": {
        type: "oauth",
        provider: "anthropic",
        email: "alice@example.com",
        access: "acc-a", // secret-scan-ok: test fixture
        refresh: "ref-a", // secret-scan-ok: test fixture
        expires: future,
      },
      "anthropic:oauth-b": {
        type: "oauth",
        provider: "anthropic",
        email: "bob@example.com",
        access: "acc-b", // secret-scan-ok: test fixture
        refresh: "ref-b", // secret-scan-ok: test fixture
        expires: future + 3_600_000,
      },
      "anthropic:key-a": {
        type: "api_key",
        provider: "anthropic",
        key: "sk-key-a-1234567890", // secret-scan-ok: test fixture
      },
      "openai:tok-a": {
        type: "token",
        provider: "openai",
        token: "tok-a-1234567890", // secret-scan-ok: test fixture
        expires: future,
      },
    },
  };
  saveAuthProfileStore(store, agentDir);
  replaceRuntimeAuthProfileStoreSnapshots([{ agentDir, store }]);
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  if (agentDir) {
    fs.rmSync(agentDir, { recursive: true, force: true });
    agentDir = "";
  }
});

async function runModelStatus(accountChat: { forOwner: boolean; isGroup?: boolean; sessionKey?: string }) {
  const reply = await maybeHandleModelDirectiveInfo({
    directives: parseInlineDirectives("/model status"),
    cfg,
    agentDir,
    activeAgentId: "main",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    defaultProvider: "anthropic",
    defaultModel: "claude-sonnet-4-6",
    aliasIndex: { byAlias: new Map(), byKey: new Map() },
    allowedModelCatalog: CATALOG,
    resetModelOverride: false,
    surface: "discord",
    accountChat,
  });
  return reply?.text ?? "";
}

describe("/model status auth summary visibility", () => {
  it("omits auth-profiles.json paths, slot counts, ordering flags, and expiries when accounts are hidden", async () => {
    const hidden = await runModelStatus({ forOwner: false, sessionKey: "agent:main:discord:dm:guest" });
    expect(hidden).toContain("🔑 Account: shown in the web chat");
    expect(hidden).toContain("[anthropic] auth: OAuth, api-key");
    expect(hidden).toContain("[openai] auth: token");
    expect(hidden).not.toContain("auth-profiles.json");
    expect(hidden).not.toContain(agentDir);
    expect(hidden).not.toContain("Auth file:");
    expect(hidden).not.toContain("(next");
    expect(hidden).not.toContain("lastGood");
    expect(hidden).not.toContain("exp ");
    expect(hidden).not.toContain("alice@example.com");
    expect(hidden).not.toContain("bob@example.com");
  });

  it("keeps full verbose auth details and store path for direct owner chats", async () => {
    const shown = await runModelStatus({ forOwner: true, sessionKey: "agent:main:main" });
    expect(shown).toContain("Auth file:");
    expect(shown).toContain("auth-profiles.json:");
    expect(shown).toContain("anthropic:oauth-a=OAuth");
    expect(shown).toContain("anthropic:oauth-b=OAuth");
    expect(shown).toContain("next");
    expect(shown).toContain("lastGood");
    expect(shown).toContain("exp ");
  });
});
