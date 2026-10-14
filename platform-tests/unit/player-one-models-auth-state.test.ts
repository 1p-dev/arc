import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/provider-auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "player-one/plugin-sdk/provider-auth",
  );
  const credentialState = await import(
    "../../runtime/src/agents/auth-profiles/credential-state.js"
  );
  return {
    ...actual,
    evaluateStoredCredentialEligibility: credentialState.evaluateStoredCredentialEligibility,
  };
});

import { providerAuthState } from "../../runtime/extensions/player-one-models/auth-state.js";

describe("player-one-models provider auth state", () => {
  let homeDir: string;
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-models-auth-"));
    for (const name of ["HOME", "USERPROFILE", "XAI_API_KEY", "ZAI_API_KEY", "Z_AI_API_KEY"]) {
      savedEnv.set(name, process.env[name]);
    }
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    delete process.env.XAI_API_KEY;
    delete process.env.ZAI_API_KEY;
    delete process.env.Z_AI_API_KEY;
  });

  afterEach(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    savedEnv.clear();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  function writeProfiles(profiles: Record<string, unknown>): void {
    const authDir = path.join(homeDir, ".1p", "agents", "default", "agent");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth-profiles.json"),
      JSON.stringify({ version: 1, profiles }),
    );
  }

  it.each([
    [
      "keyRef",
      {
        type: "api_key",
        provider: "xai",
        keyRef: { source: "vault", provider: "player-one", id: "key-item" },
      },
    ],
    [
      "tokenRef",
      {
        type: "token",
        provider: "xai",
        tokenRef: { source: "vault", provider: "player-one", id: "token-item" },
      },
    ],
    [
      "oauthRef",
      {
        type: "oauth",
        provider: "xai",
        expires: Date.now() + 60_000,
        oauthRef: { source: "vault", provider: "player-one", id: "oauth-item" },
      },
    ],
  ])("recognises a named xAI profile backed by %s", (_kind, credential) => {
    writeProfiles({ "xai:secondary": credential });

    expect(providerAuthState(["xai"], ["XAI_API_KEY"])).toBe("present");
  });

  it("matches the Z.AI provider alias and non-default profile labels", () => {
    writeProfiles({
      "z-ai:work": {
        type: "api_key",
        provider: "z-ai",
        keyRef: { source: "vault", provider: "player-one", id: "zai-item" },
      },
    });

    expect(providerAuthState(["zai", "z-ai"], ["ZAI_API_KEY", "Z_AI_API_KEY"])).toBe(
      "present",
    );
  });

  it("returns absent only when a readable store has no eligible matching profile", () => {
    writeProfiles({
      "openai:default": {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "vault", provider: "player-one", id: "openai-item" },
      },
    });

    expect(providerAuthState(["xai"], ["XAI_API_KEY"])).toBe("absent");
  });

  it("compares provider ids through the normaliser it is given, on both sides", () => {
    // A plan variant shares its base provider's key: with a normaliser that
    // maps the plan id to the base id, a credential stored under either id
    // counts for both. The ids are fixture names, not real providers.
    const normalize = (id: string) => (id === "player-one-fixture-plan" ? "player-one-fixture-base" : id);
    writeProfiles({
      "player-one-fixture-base:default": {
        type: "api_key",
        provider: "player-one-fixture-base",
        keyRef: { source: "vault", provider: "player-one", id: "base-item" },
      },
    });

    expect(providerAuthState(["player-one-fixture-plan"], [], normalize)).toBe("present");
    // Without the normaliser the ids are only lowercased, so the plan has no key.
    expect(providerAuthState(["player-one-fixture-plan"], [])).toBe("absent");
  });

  it("fails open when no auth store can be read", () => {
    expect(providerAuthState(["xai"], ["XAI_API_KEY"])).toBe("unknown");
  });
});
