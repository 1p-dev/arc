import { createCipheriv, createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { A2A_OPEN_VISITOR_HMAC_PURPOSE, A2A_SUBJECT_HMAC_PURPOSE } from "../a2a/instance-hmac.js";
import { A2A_PAIRING_PROOF_KEY_LABEL, A2A_PAIRING_PROOF_TRANSCRIPT_LABEL } from "../a2a/pairing/proof.js";
import { A2A_SIGNATURE_TAG } from "../a2a/request-auth.js";
import {
  OAUTH_REFRESH_CREDENTIAL_HASH_SALT,
  hashOAuthRefreshCredential,
} from "../agents/auth-profiles/oauth-refresh-failure.js";
import { MOVE_SIGNATURE_LABEL, MOVE_SIGNING_KEY_LABEL, moveSigningKey } from "../backup/move/auth.js";
import { FLOW_TRIGGER_ID_STATE_DIRNAME, legacyCompiledSubscriptionId } from "../flowdown/store/trigger-registry.js";
import { APNS_RELAY_SEND_SIGNATURE_LABEL } from "../infra/push-apns.relay.js";
import { VAULT_RECORD_CONTEXT_LABEL, decryptVaultRecord } from "../vault/crypto.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { LEGACY_MANAGED_GROQ_PROFILE_ID } from "../vault/managed-items.js";
import {
  VOICE_BOT_CREDENTIAL_LABEL,
  VOICE_START_PROOF_LABEL,
  deriveVoiceBotCredential,
} from "../voice/gateway-identity.js";
import { MATRIX_CRYPTO_DATABASE_PREFIX } from "./legacy-names.js";
import {
  APNS_RELAY_DEVICE_ID_HEADER,
  APNS_RELAY_SIGNATURE_HEADER,
  APNS_RELAY_SIGNED_AT_HEADER,
  WIRE_HEADER_NAMES,
  isWireHeaderName,
} from "./wire-headers.js";

/**
 * Held stored formats: the names that keep the spelling they were first
 * written with, for good.
 *
 * Operator ruling 45 (private-repo/1p/plans/rename-player-one/PLAN.md) reads old spellings
 * and writes new ones. A name that cannot be read both ways is the exception:
 * it is inside a MAC, a key derivation or an AEAD's associated data, or a
 * second program checks it byte for byte, so a new spelling would make every
 * stored secret, digest and signature unreadable. Those names are held, and
 * listed in private-repo/1p/plans/rename-player-one/sections/02-the-sweep.md#what-the-sweep-never-writes.
 *
 * Each one is asserted here by its exact bytes. A rename sweep that touches
 * one fails this file; changing a value here is a decision to break stored
 * data, never a cleanup.
 */

const HELD: ReadonlyArray<readonly [owner: string, actual: string, expected: string]> = [
  ["vault/crypto.ts VAULT_RECORD_CONTEXT_LABEL", VAULT_RECORD_CONTEXT_LABEL, "easy-vault"],
  ["a2a/instance-hmac.ts A2A_SUBJECT_HMAC_PURPOSE", A2A_SUBJECT_HMAC_PURPOSE, "easy.a2a.subject"],
  ["a2a/instance-hmac.ts A2A_OPEN_VISITOR_HMAC_PURPOSE", A2A_OPEN_VISITOR_HMAC_PURPOSE, "easy.a2a.open.visitor"],
  ["a2a/pairing/proof.ts A2A_PAIRING_PROOF_KEY_LABEL", A2A_PAIRING_PROOF_KEY_LABEL, "easy-a2a-pair-proof-key"],
  [
    "a2a/pairing/proof.ts A2A_PAIRING_PROOF_TRANSCRIPT_LABEL",
    A2A_PAIRING_PROOF_TRANSCRIPT_LABEL,
    "easy-a2a-pair-proof-transcript",
  ],
  ["a2a/request-auth.ts A2A_SIGNATURE_TAG", A2A_SIGNATURE_TAG, "easy-a2a-v1"],
  ["voice/gateway-identity.ts VOICE_BOT_CREDENTIAL_LABEL", VOICE_BOT_CREDENTIAL_LABEL, "easy-voice-bot-credential-v1"],
  ["voice/gateway-identity.ts VOICE_START_PROOF_LABEL", VOICE_START_PROOF_LABEL, "easy-voice-start-v1"],
  [
    "agents/auth-profiles/oauth-refresh-failure.ts OAUTH_REFRESH_CREDENTIAL_HASH_SALT",
    OAUTH_REFRESH_CREDENTIAL_HASH_SALT,
    "easy-oauth-refresh-v1",
  ],
  ["backup/move/auth.ts MOVE_SIGNATURE_LABEL", MOVE_SIGNATURE_LABEL, "easy-move-1"],
  ["backup/move/auth.ts MOVE_SIGNING_KEY_LABEL", MOVE_SIGNING_KEY_LABEL, "easy-move-1 request signing"],
  [
    "infra/push-apns.relay.ts APNS_RELAY_SEND_SIGNATURE_LABEL",
    APNS_RELAY_SEND_SIGNATURE_LABEL,
    "openclaw-relay-send-v1",
  ],
  ["canon/wire-headers.ts APNS_RELAY_DEVICE_ID_HEADER", APNS_RELAY_DEVICE_ID_HEADER, "x-openclaw-gateway-device-id"],
  ["canon/wire-headers.ts APNS_RELAY_SIGNATURE_HEADER", APNS_RELAY_SIGNATURE_HEADER, "x-openclaw-gateway-signature"],
  ["canon/wire-headers.ts APNS_RELAY_SIGNED_AT_HEADER", APNS_RELAY_SIGNED_AT_HEADER, "x-openclaw-gateway-signed-at-ms"],
  ["vault/managed-items.ts LEGACY_MANAGED_GROQ_PROFILE_ID", LEGACY_MANAGED_GROQ_PROFILE_ID, "groq:easy-infrastructure"],
  ["flowdown/store/trigger-registry.ts FLOW_TRIGGER_ID_STATE_DIRNAME", FLOW_TRIGGER_ID_STATE_DIRNAME, ".openclaw"],
  ["canon/legacy-names.ts MATRIX_CRYPTO_DATABASE_PREFIX", MATRIX_CRYPTO_DATABASE_PREFIX, "openclaw-matrix-"],
];

const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");

const runtimeRoot = fileURLToPath(new URL("../../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const readSource = (root: string, relative: string) => readFileSync(`${root}${relative}`, "utf8");

describe("held stored formats keep their first spelling, byte for byte", () => {
  it.each(HELD)("%s", (_owner, actual, expected) => {
    expect(hex(actual)).toBe(hex(expected));
  });

  it("holds nothing twice under different owners", () => {
    const owners = HELD.map(([owner]) => owner);
    expect(new Set(owners).size).toBe(owners.length);
  });
});

describe("what each held name protects still reads", () => {
  it("decrypts a vault record written before the rename (B1)", async () => {
    // Encrypted here exactly as the old build did, its associated data spelt
    // out longhand, so the check does not lean on the constant it pins.
    const keyProvider = new StaticVaultKeyProvider({
      activeKeyId: "host-key",
      keys: { "host-key": Buffer.alloc(32, 7) },
      protection: "memory",
    });
    const context = { vaultId: "vault-a", recordType: "item" as const, recordId: "item-a", version: 3 };
    const associated = (purpose: string) => JSON.stringify(["easy-vault", 1, "vault-a", "item", "item-a", 3, purpose]);
    const dataKey = Buffer.alloc(32, 9);
    const nonce = Buffer.alloc(12, 1);
    const cipher = createCipheriv("aes-256-gcm", dataKey, nonce);
    cipher.setAAD(Buffer.from(associated("payload"), "utf8"));
    const ciphertext = Buffer.concat([cipher.update("stored before the rename", "utf8"), cipher.final()]);
    const encrypted = {
      algorithm: "aes-256-gcm-v1",
      nonce,
      authenticationTag: cipher.getAuthTag(),
      ciphertext,
      wrappedKey: await keyProvider.wrapKey(dataKey, associated("data-key")),
    };

    const plaintext = await decryptVaultRecord({ context, encrypted, keyProvider });

    expect(plaintext.toString("utf8")).toBe("stored before the rename");
  });

  it("derives the voice-bot credential the shared voice-bot expects (B3)", () => {
    // The vector services/voice-bot/tests/test_voice_auth.py pins on its side.
    expect(deriveVoiceBotCredential("tok-abc")).toBe(
      "df7c4f6449838fb593e23b35a2d18b304ee009acca4e63ef88080addfeb2e3f1",
    );
  });

  it("fingerprints a refresh credential as the stored refresh-failure state was keyed (A4)", () => {
    const expected = createHash("sha256")
      .update("easy-oauth-refresh-v1\0openai-codex\0refresh-material", "utf8")
      .digest("hex");
    const credential = { provider: "openai-codex", refresh: "refresh-material" }; // secret-scan-ok: synthetic, hashed only
    expect(hashOAuthRefreshCredential(credential)).toBe(expected);
  });

  it("derives the move signing key an older instance stored", () => {
    const expected = createHmac("sha256", Buffer.from("code-secret", "utf8")).update("easy-move-1 request signing");
    expect(moveSigningKey("code-secret").equals(expected.digest())).toBe(true);
  });

  it("gives a flow moved into ~/.1p the trigger id its state row was stored under", () => {
    const stored = (home: string) =>
      `flow_trigger_${createHash("sha256")
        .update(
          `ws-a\0renewal\0/held-test-root/${home}/workspaces/main/flows/renewal/FLOW.md\0compiled:0:{"type":"event","source":"compiled-build"}`,
          "utf8",
        )
        .digest("hex")
        .slice(0, 32)}`;
    const id = legacyCompiledSubscriptionId({
      workspaceId: "ws-a",
      flowName: "renewal",
      flowPath: "/held-test-root/.1p/workspaces/main/flows/renewal/FLOW.md",
      index: 0,
      contract: {},
    });
    expect(id).toBe(stored(".openclaw"));
  });

  it("keeps the relay's own header names out of our header family", () => {
    for (const name of [APNS_RELAY_DEVICE_ID_HEADER, APNS_RELAY_SIGNATURE_HEADER, APNS_RELAY_SIGNED_AT_HEADER]) {
      expect(WIRE_HEADER_NAMES).not.toContain(name);
      // The family filters take the old `x-openclaw-` prefix from older callers; not these.
      expect(isWireHeaderName(name), name).toBe(false);
    }
  });
});

describe("copies outside the runtime's import graph agree", () => {
  it("the voice-bot checks starts with the same label, and its tests derive credentials with ours", () => {
    const source = readSource(repoRoot, "services/voice-bot/src/voice_bot/auth.py");
    expect(source).toContain(`START_PROOF_LABEL = "${VOICE_START_PROOF_LABEL}"`);
    const tests = readSource(repoRoot, "services/voice-bot/tests/test_voice_auth.py");
    expect(tests).toContain(`RUNTIME_CREDENTIAL_LABEL = "${VOICE_BOT_CREDENTIAL_LABEL}"`);
  });

  it("the Matrix extension opens its crypto stores under the held prefix, and uses it", () => {
    const source = readSource(runtimeRoot, "extensions/matrix/src/matrix/client/create-client.ts");
    expect(source).toContain(`export const MATRIX_CRYPTO_DATABASE_PREFIX = "${MATRIX_CRYPTO_DATABASE_PREFIX}";`);
    expect(source).toContain(
      "const cryptoDatabasePrefix = `${MATRIX_CRYPTO_DATABASE_PREFIX}${storagePaths.accountKey}-${storagePaths.tokenHash}`;",
    );
  });

  it("the Mattermost extension signs its buttons under the held key, and uses it", () => {
    const source = readSource(runtimeRoot, "extensions/mattermost/src/mattermost/interactions.ts");
    expect(source).toContain('export const MATTERMOST_INTERACTION_SECRET_KEY = "openclaw-mattermost-interactions";');
    expect(source).toContain('createHmac("sha256", MATTERMOST_INTERACTION_SECRET_KEY)');
  });
});
