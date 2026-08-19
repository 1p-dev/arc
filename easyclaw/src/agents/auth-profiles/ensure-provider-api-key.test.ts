import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureProviderApiKeyProfileWithLock } from "./ensure-provider-api-key.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";
import type { AuthProfileStore } from "./types.js";

describe("ensureProviderApiKeyProfileWithLock", () => {
  let agentDir: string;
  let authPath: string;
  let previousSingleStore: string | undefined;

  const writeStore = (profiles: AuthProfileStore["profiles"]) => {
    fs.writeFileSync(authPath, `${JSON.stringify({ version: 1, profiles }, null, 2)}\n`, "utf8");
  };
  const readStore = () => JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-provider-api-key-"));
    authPath = path.join(agentDir, "auth-profiles.json");
    previousSingleStore = process.env.OPENCLAW_AUTH_SINGLE_STORE;
    process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.OPENCLAW_AUTH_SINGLE_STORE;
    } else {
      process.env.OPENCLAW_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("creates an API-key profile without replacing other profiles", async () => {
    writeStore({
      "openai:default": { type: "api_key", provider: "openai", key: "sk-existing" }, // pragma: allowlist secret
    });

    const result = await ensureProviderApiKeyProfileWithLock({
      provider: "anthropic",
      key: "sk-new", // pragma: allowlist secret
      agentDir,
    });

    expect(result).toEqual({ status: "created", profileId: "anthropic:default" });
    expect(readStore().profiles).toEqual({
      "openai:default": { type: "api_key", provider: "openai", key: "sk-existing" }, // pragma: allowlist secret
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-new" }, // pragma: allowlist secret
    });
  });

  it("treats an existing provider profile as authoritative and never overwrites it", async () => {
    writeStore({
      "custom:work": { type: "api_key", provider: "custom", key: "KEEP-ME" }, // pragma: allowlist secret
    });

    const result = await ensureProviderApiKeyProfileWithLock({
      provider: "custom",
      key: "sk-different", // pragma: allowlist secret
      agentDir,
    });

    expect(result).toEqual({ status: "already_present", profileId: "custom:work" });
    expect(readStore().profiles["custom:work"]).toMatchObject({ key: "KEEP-ME" }); // pragma: allowlist secret
    expect(readStore().profiles["custom:default"]).toBeUndefined();
  });

  it("checks presence without writing when no literal key is available", async () => {
    const result = await ensureProviderApiKeyProfileWithLock({ provider: "custom", agentDir });

    expect(result).toEqual({ status: "missing_key" });
    expect(fs.existsSync(authPath)).toBe(false);
  });

  it("refuses to overwrite an occupied default profile id", async () => {
    writeStore({
      "custom:default": { type: "api_key", provider: "other", key: "KEEP-ME" }, // pragma: allowlist secret
    });

    const result = await ensureProviderApiKeyProfileWithLock({
      provider: "custom",
      key: "sk-new", // pragma: allowlist secret
      agentDir,
    });

    expect(result).toEqual({ status: "profile_id_conflict", profileId: "custom:default" });
    expect(readStore().profiles["custom:default"]).toMatchObject({
      provider: "other",
      key: "KEEP-ME", // pragma: allowlist secret
    });
  });

  it("fails closed without altering a corrupt store", async () => {
    const corrupt = "{ not valid json";
    fs.writeFileSync(authPath, corrupt, "utf8");

    const result = await ensureProviderApiKeyProfileWithLock({
      provider: "custom",
      key: "sk-new", // pragma: allowlist secret
      agentDir,
    });

    expect(result).toEqual({ status: "store_unavailable" });
    expect(fs.readFileSync(authPath, "utf8")).toBe(corrupt);
  });

  it("serialises concurrent add-only attempts so exactly one key wins", async () => {
    const results = await Promise.all([
      ensureProviderApiKeyProfileWithLock({ provider: "custom", key: "sk-first", agentDir }), // pragma: allowlist secret
      ensureProviderApiKeyProfileWithLock({ provider: "custom", key: "sk-second", agentDir }), // pragma: allowlist secret
    ]);

    expect(results.map((result) => result.status).toSorted()).toEqual([
      "already_present",
      "created",
    ]);
    expect(Object.keys(readStore().profiles)).toEqual(["custom:default"]);
    expect(readStore().profiles["custom:default"]).toMatchObject({
      type: "api_key",
      key: expect.stringMatching(/^sk-(first|second)$/), // pragma: allowlist secret
    });
  });
});
