/**
 * The retired voice key store is read for provider names only, for the re-add
 * notice (plan one-provider-connection, phase 6): never a key, a reference or
 * an endpoint, and a store that is missing, unreadable or hand-edited names
 * nothing rather than throwing.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { retiredVoiceKeyStoreProviders } from "./retired-key-store.js";

// Inert fixture values, never real keys.
const LEGACY_KEY = "fixture-legacy-voice-key"; // secret-scan-ok: inert fixture

describe("the retired voice key store's providers", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-key-store-"));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function write(relative: string, value: unknown): void {
    const file = path.join(stateDir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  }

  it("names the providers its bindings and its older per-agent files held, in the canon's order", () => {
    write("credentials/voice-bindings.json", {
      version: 1,
      credentials: {
        "voice:openai:default": {
          credentialId: "voice:openai:default",
          provider: "openai",
          ref: { source: "vault", provider: "player-one", id: "fixture-item" },
        },
      },
    });
    write("agents/main/agent/voice-credentials.json", {
      version: 1,
      profiles: {
        "voice:elevenlabs:default": { type: "api_key", provider: "ElevenLabs", key: LEGACY_KEY },
        // Not a voice credential: an older file's other entries are not the store's.
        "anthropic:default": { type: "api_key", provider: "anthropic", key: LEGACY_KEY },
      },
    });
    const providers = retiredVoiceKeyStoreProviders(stateDir);
    expect(providers).toEqual(["elevenlabs", "openai"]);
    expect(JSON.stringify(providers)).not.toContain(LEGACY_KEY);
  });

  it("names only voice call providers, whatever a hand-edited file says", () => {
    write("credentials/voice-bindings.json", {
      version: 1,
      credentials: { a: { provider: "deepgram" }, b: { provider: 7 }, c: null, d: { provider: "__proto__" } },
    });
    expect(retiredVoiceKeyStoreProviders(stateDir)).toEqual([]);
  });

  it("names nothing for a missing, unreadable or malformed store", () => {
    expect(retiredVoiceKeyStoreProviders(stateDir)).toEqual([]);
    write("credentials/voice-bindings.json", "{ not json");
    write("agents/main/agent/voice-credentials.json", "[1, 2]");
    expect(retiredVoiceKeyStoreProviders(stateDir)).toEqual([]);
    expect(retiredVoiceKeyStoreProviders(path.join(stateDir, "does-not-exist"))).toEqual([]);
  });
});
