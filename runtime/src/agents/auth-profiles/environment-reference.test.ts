// A temp agent dir must be read as its own store, not the canonical HOME one
// (see auth-profiles.ensureauthprofilestore.test.ts); the decision is memoised
// per process, so this runs before the first path resolution.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { environmentReferenceOf, evaluateStoredCredentialEligibility } from "./credential-state.js";
import { resolveApiKeyForProfile } from "./oauth.js";
import { environmentReferenceProfilesIn, loadAuthProfileStoreForAgent } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/**
 * An auth profile whose key only references an environment variable is not a
 * provider connection (operator, 2026-11-13): a key in the environment is only
 * ever imported, and such a profile is the same key by another road. It is
 * removed on load, never eligible and never resolved at dispatch; its variable
 * stays importable and the re-add notice names it. A reference to a file or a
 * command is left as it is.
 */

const ENV_VAR = "FIXTURE_REFERENCED_OPENAI_KEY";
const ENV_VALUE = "sk-fixture-from-environment"; // secret-scan-ok: fake fixture

const envKeyRef = { source: "env" as const, provider: "default", id: ENV_VAR };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("an auth profile whose key only references the environment", () => {
  it("is recognised however the reference is written, and a file, command or Vault reference is not", () => {
    expect(environmentReferenceOf({ type: "api_key", provider: "openai", keyRef: envKeyRef })).toBe(ENV_VAR);
    expect(environmentReferenceOf({ type: "api_key", provider: "openai", key: `\${${ENV_VAR}}` })).toBe(ENV_VAR);
    expect(environmentReferenceOf({ type: "token", provider: "github-copilot", tokenRef: envKeyRef })).toBe(ENV_VAR);
    // The reference wins over a plain value beside it, as the secrets layer reads it.
    expect(environmentReferenceOf({ type: "api_key", provider: "openai", key: "sk-plain", keyRef: envKeyRef })).toBe(
      ENV_VAR,
    );
    for (const keyRef of [
      { source: "file", provider: "local", id: "/providers/openai/apiKey" },
      { source: "exec", provider: "vault-cli", id: "openai/api-key" },
      { source: "vault", provider: "player-one", id: "item-1" },
    ]) {
      expect(environmentReferenceOf({ type: "api_key", provider: "openai", keyRef }), keyRef.source).toBeUndefined();
    }
    expect(environmentReferenceOf({ type: "api_key", provider: "openai", key: "sk-plain" })).toBeUndefined();
  });

  it("is never eligible, while a file reference still is", () => {
    expect(
      evaluateStoredCredentialEligibility({ credential: { type: "api_key", provider: "openai", keyRef: envKeyRef } }),
    ).toEqual({ eligible: false, reasonCode: "missing_credential" });
    expect(
      evaluateStoredCredentialEligibility({
        credential: {
          type: "api_key",
          provider: "openai",
          keyRef: { source: "file", provider: "local", id: "/providers/openai/apiKey" },
        },
      }),
    ).toEqual({ eligible: true, reasonCode: "ok" });
  });

  it("is removed on load, and the file's copy is still named for the re-add notice until a save drops it", () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-auth-env-ref-"));
    try {
      const raw = {
        version: 1,
        profiles: {
          "openai:default": { type: "api_key", provider: "openai", keyRef: envKeyRef },
          "github-copilot:default": { type: "token", provider: "github-copilot", token: `\${FIXTURE_COPILOT_TOKEN}` }, // secret-scan-ok: a reference, not a value
          "anthropic:default": {
            type: "api_key",
            provider: "anthropic",
            keyRef: { source: "vault", provider: "player-one", id: "item-anthropic" },
          },
          // An id that is no variable's name (a key pasted where the name goes):
          // dropped all the same, and never named, since names reach a prompt.
          "openai:pasted": {
            type: "api_key",
            provider: "openai",
            keyRef: { source: "env", provider: "default", id: "sk-pasted key value" }, // secret-scan-ok: fake fixture
          },
        },
      };
      fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), `${JSON.stringify(raw, null, 2)}\n`, "utf8");

      const store = loadAuthProfileStoreForAgent(agentDir, { mode: "canonical-no-external-sync" });
      expect(Object.keys(store.profiles)).toEqual(["anthropic:default"]);
      expect(environmentReferenceProfilesIn(raw)).toEqual([
        { provider: "openai", name: ENV_VAR },
        { provider: "github-copilot", name: "FIXTURE_COPILOT_TOKEN" },
      ]);
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("is never resolved at dispatch, with its variable present", async () => {
    vi.stubEnv(ENV_VAR, ENV_VALUE);
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:default": { type: "api_key", provider: "openai", keyRef: envKeyRef },
        "openai:inline": { type: "api_key", provider: "openai", key: `\${${ENV_VAR}}` },
        "openai:plain": { type: "api_key", provider: "openai", key: "sk-fixture-stored" }, // secret-scan-ok: fake fixture
      },
    };
    for (const profileId of ["openai:default", "openai:inline"]) {
      expect(await resolveApiKeyForProfile({ cfg: {}, store, profileId }), profileId).toBeNull();
    }
    // The control: a key the profile holds itself still resolves.
    expect((await resolveApiKeyForProfile({ cfg: {}, store, profileId: "openai:plain" }))?.apiKey).toBe(
      "sk-fixture-stored",
    );
  });
});
