/**
 * T-1211 (read side): Existing single-line Vault secrets (`api-key`, `password`,
 * and single-line `secret-text`) stored with one trailing CR, LF, or CRLF reach
 * `player-one-vault` substitution, broker HTTP injection, env/file delivery,
 * and every other material read without that trailing line break, while stored
 * bytes stay untouched and multi-line kinds stay byte-exact.
 *
 * All values below are synthetic test strings, never real credential shapes.
 */
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateSandboxCache } from "../agents/sandbox/sandboxed-agents.js";
import { VaultBrokerControlClient } from "./broker-control.js";
import { prepareVaultExecReferenceSecrets } from "./exec-use.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { BACKUP_EXPORT_SOURCE_TYPE, BACKUP_UNLOCK_CODE_TAG } from "./provenance.js";
import * as vaultServiceModule from "./service.js";
const { VaultService } = vaultServiceModule;
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultItemKind } from "./types.js";

const SYNTHETIC_TOKEN_43 = "synthetic-api-token-43-bytes-0123456789abcd"; // secret-scan-ok
const SYNTHETIC_PASSWORD = "synthetic-password-value-002"; // secret-scan-ok
const SYNTHETIC_SECRET_LINE = "synthetic-single-line-secret-text-read"; // secret-scan-ok

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "vault-test",
  purpose: "test read-side trailing newline trimming",
  operator: true,
};

const testConfig = {
  agents: {
    list: [
      { id: "main", name: "Alice", default: true },
      { id: "worker-a", name: "Ada" },
      { id: "claude", name: "Claude", harness: { kind: "claude" } },
    ],
  },
};

const EVLT_MAGIC = Buffer.from("EVLT", "ascii");
const FRAME_HEADER_BYTES = 20;
const FRAME_KIND = {
  controlHello: 0x01,
  registerSession: 0x02,
  authorizeRequest: 0x04,
  authorizeResult: 0x05,
  capability: 0x20,
  secret: 0x21,
  ack: 0x3e,
} as const;

function encodeBrokerFrame(kind: number, streamId: bigint, payload: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  EVLT_MAGIC.copy(frame, 0);
  frame[4] = 1;
  frame[5] = kind;
  frame.writeUInt16BE(0, 6);
  frame.writeBigUInt64BE(streamId, 8);
  frame.writeUInt32BE(payload.byteLength, 16);
  Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

function encodeBrokerJsonFrame(kind: number, streamId: bigint, value: unknown): Buffer {
  return encodeBrokerFrame(kind, streamId, Buffer.from(JSON.stringify(value), "utf8"));
}

type DecodedFrame = { kind: number; streamId: bigint; payload: Buffer };

function decodeFramesFromBuffer(buffer: Buffer): { frames: DecodedFrame[]; rest: Buffer } {
  const frames: DecodedFrame[] = [];
  let offset = 0;
  while (buffer.length - offset >= FRAME_HEADER_BYTES) {
    const length = buffer.readUInt32BE(offset + 16);
    if (buffer.length - offset < FRAME_HEADER_BYTES + length) {
      break;
    }
    frames.push({
      kind: buffer[offset + 5] ?? 0,
      streamId: buffer.readBigUInt64BE(offset + 8),
      payload: Buffer.from(buffer.subarray(offset + FRAME_HEADER_BYTES, offset + FRAME_HEADER_BYTES + length)),
    });
    offset += FRAME_HEADER_BYTES + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

let root: string;
let store: VaultStore;
let service: vaultServiceModule.VaultService;
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "vault-read-trim-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = root;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(testConfig));
  invalidateSandboxCache();
  store = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-v1",
      keys: { "test-v1": Buffer.alloc(32, 9) },
      protection: "memory",
    }),
  });
  service = new VaultService({ store });
  await service.initialize();
});

afterEach(async () => {
  store.close();
  invalidateSandboxCache();
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

async function seedLegacyItem(params: {
  kind: VaultItemKind;
  title: string;
  raw: string;
  tags?: string[];
  provenance?: { sourceType: string; sourceId?: string };
  projectId?: string;
}) {
  // Seed directly through VaultStore to simulate items written before #1236.
  const created = await store.createItem({
    metadata: {
      kind: params.kind,
      title: params.title,
      tags: params.tags ?? [],
      aliases: [],
      ...(params.provenance ? { provenance: params.provenance } : {}),
    },
    material: Buffer.from(params.raw, "utf8"),
    projectId: params.projectId,
  });
  // Refresh VaultService's in-memory index so search/source lookups see the seeded item.
  service = new VaultService({ store });
  await service.initialize();
  return created;
}

describe("trimSingleLineVaultMaterialOnRead", () => {
  it("strips one trailing LF, CRLF, or CR from api-key, password, and single-line secret-text without mutating input", () => {
    const cases: Array<{ kind: VaultItemKind; raw: string; expected: string }> = [
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\n`, expected: SYNTHETIC_TOKEN_43 },
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\r\n`, expected: SYNTHETIC_TOKEN_43 },
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\r`, expected: SYNTHETIC_TOKEN_43 },
      { kind: "api-key", raw: SYNTHETIC_TOKEN_43, expected: SYNTHETIC_TOKEN_43 },
      { kind: "password", raw: `${SYNTHETIC_PASSWORD}\n`, expected: SYNTHETIC_PASSWORD },
      { kind: "password", raw: `${SYNTHETIC_PASSWORD}\r\n`, expected: SYNTHETIC_PASSWORD },
      { kind: "password", raw: `${SYNTHETIC_PASSWORD}\r`, expected: SYNTHETIC_PASSWORD },
      // Trailing space before the single newline is preserved.
      { kind: "password", raw: `${SYNTHETIC_PASSWORD} \r\n`, expected: `${SYNTHETIC_PASSWORD} ` },
      { kind: "secret-text", raw: `${SYNTHETIC_SECRET_LINE}\n`, expected: SYNTHETIC_SECRET_LINE },
      { kind: "secret-text", raw: `${SYNTHETIC_SECRET_LINE}\r\n`, expected: SYNTHETIC_SECRET_LINE },
      { kind: "secret-text", raw: `${SYNTHETIC_SECRET_LINE}\r`, expected: SYNTHETIC_SECRET_LINE },
    ];

    for (const entry of cases) {
      const input = Buffer.from(entry.raw, "utf8");
      const snapshot = Buffer.from(input);
      const trimmed = vaultServiceModule.trimSingleLineVaultMaterialOnRead(entry.kind, input);
      expect(Buffer.isBuffer(trimmed)).toBe(true);
      expect(trimmed.toString("utf8")).toBe(entry.expected);
      expect(Buffer.compare(input, snapshot)).toBe(0);
    }
  });

  it("leaves repeated trailing newlines, multi-line content, newline-only payloads, and empty buffers byte-exact", () => {
    const unchangedCases: Array<{ kind: VaultItemKind; raw: string }> = [
      // More than one trailing line break is not trimmed in a loop or half-stripped.
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\n\n` },
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\r\n\r\n` },
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\r\r` },
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\n\r` },
      { kind: "password", raw: `${SYNTHETIC_PASSWORD}\n\n` },
      { kind: "secret-text", raw: `${SYNTHETIC_SECRET_LINE}\n\n` },
      // Multi-line values (including pretty-printed JSON in secret-text and legacy multi-line api-key/password) stay exact.
      { kind: "secret-text", raw: '{\n  "token": "synthetic-json"\n}\n' },
      { kind: "secret-text", raw: `\n${SYNTHETIC_SECRET_LINE}\n` },
      { kind: "api-key", raw: "synthetic-line-1\nsynthetic-line-2\n" },
      { kind: "password", raw: "synthetic-pass-1\r\nsynthetic-pass-2\r\n" },
      // Newline-only and empty payloads are never trimmed down to empty.
      { kind: "api-key", raw: "\n" },
      { kind: "api-key", raw: "\r\n" },
      { kind: "password", raw: "\r" },
      { kind: "secret-text", raw: "\n" },
      { kind: "api-key", raw: "" },
    ];

    for (const entry of unchangedCases) {
      const input = Buffer.from(entry.raw, "utf8");
      const result = vaultServiceModule.trimSingleLineVaultMaterialOnRead(entry.kind, input);
      expect(Buffer.compare(result, input)).toBe(0);
    }
  });

  it("never trims multi-line kinds (private-key, certificate, secure-note, oauth-bundle, credential-bundle)", () => {
    const multiLineKinds: VaultItemKind[] = [
      "private-key",
      "certificate",
      "secure-note",
      "oauth-bundle",
      "credential-bundle",
    ];
    for (const kind of multiLineKinds) {
      for (const raw of [
        "synthetic-single-line-value\n",
        "synthetic-single-line-value\r\n",
        "synthetic-single-line-value\r",
        "-----BEGIN SYNTHETIC-----\nbody\n-----END SYNTHETIC-----\n",
      ]) {
        const input = Buffer.from(raw, "utf8");
        const result = vaultServiceModule.trimSingleLineVaultMaterialOnRead(kind, input);
        expect(Buffer.compare(result, input)).toBe(0);
      }
    }
  });
});

describe("VaultService read paths trim one trailing CR/LF on legacy single-line items without rewriting storage", () => {
  it("trims across every consumer material read path while keeping stored bytes and backup export untouched", async () => {
    const legacyApiKeyRaw = `${SYNTHETIC_TOKEN_43}\n`;
    const legacyPasswordRaw = `${SYNTHETIC_PASSWORD}\r\n`;
    const legacySecretTextRaw = `${SYNTHETIC_SECRET_LINE}\r`;

    const apiKeyItem = await seedLegacyItem({
      kind: "api-key",
      title: "Legacy d1 admin token",
      raw: legacyApiKeyRaw,
      provenance: { sourceType: "legacy-migration", sourceId: "legacy-api-source" },
    });
    const passwordItem = await seedLegacyItem({
      kind: "password",
      title: "Legacy backup unlock password",
      raw: legacyPasswordRaw,
      tags: [BACKUP_UNLOCK_CODE_TAG],
      provenance: { sourceType: BACKUP_EXPORT_SOURCE_TYPE, sourceId: "export-001" },
    });
    const secretTextItem = await seedLegacyItem({
      kind: "secret-text",
      title: "Legacy single-line secret text",
      raw: legacySecretTextRaw,
    });

    // Grant access for agent, integration, and harness recipients.
    for (const itemId of [apiKeyItem.id, passwordItem.id, secretTextItem.id]) {
      await service.grantItem(operator, {
        itemId,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "use"],
      });
      await service.grantItem(operator, {
        itemId,
        principalType: "integration",
        principalId: "provider:synthetic",
        actions: ["use"],
      });
      await service.grantItem(operator, {
        itemId,
        principalType: "harness",
        principalId: "claude",
        actions: ["discover", "use"],
      });
    }

    const agentCtx: VaultAuthorizationContext = {
      principalType: "agent",
      principalId: "worker-a",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:read-trim",
      consumer: "player-one-vault",
      purpose: "test command use",
      runtimeIdentity: "uid:22001",
    };
    const integrationCtx: VaultAuthorizationContext = {
      principalType: "integration",
      principalId: "provider:synthetic",
      consumer: "provider:synthetic",
      purpose: "test integration resolve",
    };
    const harnessCtx: VaultAuthorizationContext = {
      principalType: "harness",
      principalId: "claude",
      consumer: "harness-mcp",
      purpose: "test harness delivery",
    };

    // 1. authorizeUseSession (player-one-vault substitution, env, file, broker HTTP injection, local harness key files)
    const binding = await service.createUseBinding(operator, {
      itemId: apiKeyItem.id,
      principalType: "agent",
      principalId: "worker-a",
      consumer: "player-one-vault",
      purpose: "test command use",
      policy: { protocol: "command" },
    });
    const opened = await service.openUseSession(agentCtx, { bindingId: binding.id });
    const authorized = await service.authorizeUseSession(opened.capability, agentCtx);
    expect(authorized.material.toString("utf8")).toBe(SYNTHETIC_TOKEN_43);

    // 2. resolveForIntegration & resolveImportedForIntegration (internal reads)
    expect((await service.resolveForIntegration(integrationCtx, apiKeyItem.id)).toString("utf8")).toBe(
      SYNTHETIC_TOKEN_43,
    );
    expect((await service.resolveForIntegration(integrationCtx, passwordItem.id)).toString("utf8")).toBe(
      SYNTHETIC_PASSWORD,
    );
    expect((await service.resolveForIntegration(integrationCtx, secretTextItem.id)).toString("utf8")).toBe(
      SYNTHETIC_SECRET_LINE,
    );
    expect((await service.resolveImportedForIntegration(integrationCtx, "legacy-api-source"))?.toString("utf8")).toBe(
      SYNTHETIC_TOKEN_43,
    );

    // 3. resolveForHarnessMcp (harness MCP env/header delivery)
    expect((await service.resolveForHarnessMcp(harnessCtx, apiKeyItem.id)).toString("utf8")).toBe(SYNTHETIC_TOKEN_43);

    // 4. resolveForRemoteHarnessKeyFile (remote harness key file via Sidekick)
    expect((await service.resolveForRemoteHarnessKeyFile(harnessCtx, secretTextItem.id)).toString("utf8")).toBe(
      SYNTHETIC_SECRET_LINE,
    );

    // 5. readManagedMaterialForValidation (operator validation read)
    expect((await service.readManagedMaterialForValidation(operator, apiKeyItem.id)).toString("utf8")).toBe(
      SYNTHETIC_TOKEN_43,
    );

    // 6. consumeLease (use lease consumption)
    const leased = await service.getItem(agentCtx, { itemId: passwordItem.id, mode: "use" });
    expect(leased.mode).toBe("use");
    if (leased.mode === "use") {
      expect((await service.consumeLease(leased.lease, agentCtx)).toString("utf8")).toBe(SYNTHETIC_PASSWORD);
    }

    // 7. Backup code reads (readBackupCodeForOperator, resolveForBackupUnlock, resolveForBackupMoveCode)
    expect((await service.readBackupCodeForOperator(operator, passwordItem.id)).toString("utf8")).toBe(
      SYNTHETIC_PASSWORD,
    );
    expect((await service.resolveForBackupUnlock(agentCtx, passwordItem.id)).toString("utf8")).toBe(SYNTHETIC_PASSWORD);
    expect((await service.resolveForBackupMoveCode(agentCtx, secretTextItem.id)).toString("utf8")).toBe(
      SYNTHETIC_SECRET_LINE,
    );

    // 8. readImportedMaterialForRecovery (operator recovery read)
    const recovered = await service.readImportedMaterialForRecovery(operator, {
      sourceId: "legacy-api-source",
      sourceType: "legacy-migration",
    });
    expect(recovered?.toString("utf8")).toBe(SYNTHETIC_TOKEN_43);

    // 9. listMaskableSecrets includes trimmed secret values
    const maskable = await service.listMaskableSecrets();
    expect(maskable.find((entry) => entry.name === "Legacy d1 admin token")?.values).toEqual([SYNTHETIC_TOKEN_43]);

    // 10. exportItemsForBackup keeps raw stored bytes untouched
    const exported = new Map<string, string>();
    for await (const entry of service.exportItemsForBackup(operator)) {
      exported.set(entry.item.id, entry.material.toString("utf8"));
      entry.material.fill(0);
    }
    expect(exported.get(apiKeyItem.id)).toBe(legacyApiKeyRaw);
    expect(exported.get(passwordItem.id)).toBe(legacyPasswordRaw);
    expect(exported.get(secretTextItem.id)).toBe(legacySecretTextRaw);

    // 11. Stored bytes in VaultStore were NEVER rewritten by any read path
    expect((await store.getMaterial(apiKeyItem.id)).toString("utf8")).toBe(legacyApiKeyRaw);
    expect((await store.getMaterial(passwordItem.id)).toString("utf8")).toBe(legacyPasswordRaw);
    expect((await store.getMaterial(secretTextItem.id)).toString("utf8")).toBe(legacySecretTextRaw);
  });

  it("keeps multi-line kinds and multi-line secret-text byte-exact across read paths", async () => {
    const exactItems: Array<{ kind: VaultItemKind; title: string; raw: string }> = [
      {
        kind: "private-key",
        title: "Legacy PEM key",
        raw: "-----BEGIN SYNTHETIC KEY-----\nline-1\n-----END SYNTHETIC KEY-----\n",
      },
      {
        kind: "certificate",
        title: "Legacy PEM cert",
        raw: "-----BEGIN SYNTHETIC CERT-----\nbody\n-----END SYNTHETIC CERT-----\r\n",
      },
      {
        kind: "secure-note",
        title: "Legacy secure note",
        raw: "single-line secure note ending in lf\n",
      },
      {
        kind: "oauth-bundle",
        title: "Legacy oauth bundle",
        raw: '{"access":"synthetic-access-token"}\n',
      },
      {
        kind: "credential-bundle",
        title: "Legacy credential bundle",
        raw: '{"client_secret":"synthetic-client-secret"}\r\n',
      },
      {
        kind: "secret-text",
        title: "Legacy multiline secret text",
        raw: '{\n  "client_id": "synthetic-id"\n}\n',
      },
    ];

    const integrationCtx: VaultAuthorizationContext = {
      principalType: "integration",
      principalId: "provider:synthetic",
      consumer: "provider:synthetic",
      purpose: "test exact multiline read",
    };
    const agentCtx: VaultAuthorizationContext = {
      principalType: "agent",
      principalId: "worker-a",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:exact-read",
      consumer: "player-one-vault",
      purpose: "test exact command use",
      runtimeIdentity: "uid:22001",
    };

    for (const entry of exactItems) {
      const item = await seedLegacyItem(entry);
      await service.grantItem(operator, {
        itemId: item.id,
        principalType: "integration",
        principalId: "provider:synthetic",
        actions: ["use"],
      });
      await service.grantItem(operator, {
        itemId: item.id,
        principalType: "agent",
        principalId: "worker-a",
        actions: entry.kind === "secure-note" ? ["discover", "use", "read"] : ["discover", "use"],
      });

      const expected = Buffer.from(entry.raw, "utf8");
      expect(Buffer.compare(await service.resolveForIntegration(integrationCtx, item.id), expected)).toBe(0);
      expect(Buffer.compare(await service.readManagedMaterialForValidation(operator, item.id), expected)).toBe(0);

      const binding = await service.createUseBinding(operator, {
        itemId: item.id,
        principalType: "agent",
        principalId: "worker-a",
        consumer: "player-one-vault",
        purpose: "test exact command use",
        policy: { protocol: "command" },
      });
      const opened = await service.openUseSession(agentCtx, { bindingId: binding.id });
      const authorized = await service.authorizeUseSession(opened.capability, agentCtx);
      expect(Buffer.compare(authorized.material, expected)).toBe(0);

      if (entry.kind === "secure-note") {
        const readResult = await service.getItem(agentCtx, { itemId: item.id, mode: "read" });
        expect(readResult.mode).toBe("read");
        if (readResult.mode === "read") {
          expect(Buffer.compare(readResult.value, expected)).toBe(0);
        }
      }
    }
  });

  it("delivers trimmed bytes over the VaultBrokerControlClient wire protocol for legacy api-key and byte-exact for private-key", async () => {
    const apiKeyItem = await seedLegacyItem({
      kind: "api-key",
      title: "Legacy broker api-key",
      raw: `${SYNTHETIC_TOKEN_43}\n`,
    });
    const privateKeyRaw = "-----BEGIN SYNTHETIC KEY-----\nbody\n-----END SYNTHETIC KEY-----\n";
    const privateKeyItem = await seedLegacyItem({
      kind: "private-key",
      title: "Legacy broker private-key",
      raw: privateKeyRaw,
    });

    for (const itemId of [apiKeyItem.id, privateKeyItem.id]) {
      await service.grantItem(operator, {
        itemId,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "use"],
      });
    }

    const agentCtx: VaultAuthorizationContext = {
      principalType: "agent",
      principalId: "worker-a",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:broker-wire",
      consumer: "player-one-vault",
      purpose: "test broker wire delivery",
      runtimeIdentity: "uid:22001",
    };

    const socketPath = path.join(root, "control.sock");
    let brokerConn: net.Socket | undefined;
    const receivedSecrets = new Map<bigint, Buffer>();
    const secretResolvers = new Map<bigint, (secret: Buffer) => void>();

    const server = net.createServer((socket) => {
      brokerConn = socket;
      let pending: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        pending = Buffer.concat([pending, bytes]);
        const { frames, rest } = decodeFramesFromBuffer(pending);
        pending = rest;
        for (const frame of frames) {
          if (frame.kind === FRAME_KIND.controlHello || frame.kind === FRAME_KIND.capability) {
            socket.write(encodeBrokerJsonFrame(FRAME_KIND.ack, frame.streamId, { ok: true, affected: 1 }));
          } else if (frame.kind === FRAME_KIND.secret) {
            receivedSecrets.set(frame.streamId, frame.payload);
            secretResolvers.get(frame.streamId)?.(frame.payload);
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = new VaultBrokerControlClient({ socketPath, platform: "linux", service });
    try {
      await client.start();

      const requestSecretOverWire = async (itemId: string, streamId: bigint): Promise<Buffer> => {
        const binding = await service.createUseBinding(operator, {
          itemId,
          principalType: "agent",
          principalId: "worker-a",
          consumer: "player-one-vault",
          purpose: "test broker wire delivery",
          policy: { protocol: "command" },
        });
        const opened = await service.openUseSession(agentCtx, { bindingId: binding.id });
        await client.register(opened, agentCtx);

        const waitSecret = new Promise<Buffer>((resolve) => {
          const existing = receivedSecrets.get(streamId);
          if (existing) {
            resolve(existing);
          } else {
            secretResolvers.set(streamId, resolve);
          }
        });
        brokerConn!.write(
          encodeBrokerJsonFrame(FRAME_KIND.authorizeRequest, streamId, {
            sessionId: opened.session.id,
            bindingId: opened.binding.id,
            itemId: opened.session.itemId,
            itemVersion: opened.session.itemVersion,
            policyEpoch: opened.session.policyEpoch,
            bindingRevision: opened.session.bindingRevision,
            principalId: opened.session.principalId,
            runtimeIdentity: opened.session.runtimeIdentity,
            consumer: opened.session.consumer,
            purpose: opened.session.purpose,
          }),
        );
        brokerConn!.write(encodeBrokerFrame(FRAME_KIND.capability, streamId, Buffer.from(opened.capability, "utf8")));
        return await waitSecret;
      };

      const apiKeyWire = await requestSecretOverWire(apiKeyItem.id, 100n);
      expect(apiKeyWire.toString("utf8")).toBe(SYNTHETIC_TOKEN_43);
      expect((await store.getMaterial(apiKeyItem.id)).toString("utf8")).toBe(`${SYNTHETIC_TOKEN_43}\n`);

      const privateKeyWire = await requestSecretOverWire(privateKeyItem.id, 101n);
      expect(privateKeyWire.toString("utf8")).toBe(privateKeyRaw);
    } finally {
      client.stop();
      brokerConn?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("delivers trimmed secrets through paired-node exec substitution (prepareVaultExecReferenceSecrets)", async () => {
    const apiKeyItem = await seedLegacyItem({
      kind: "api-key",
      title: "Legacy node exec api-key",
      raw: `${SYNTHETIC_TOKEN_43}\r\n`,
    });
    const privateKeyRaw = "-----BEGIN SYNTHETIC KEY-----\nnode-body\n-----END SYNTHETIC KEY-----\n";
    const privateKeyItem = await seedLegacyItem({
      kind: "private-key",
      title: "Legacy node exec private-key",
      raw: privateKeyRaw,
    });

    for (const itemId of [apiKeyItem.id, privateKeyItem.id]) {
      await service.grantItem(operator, {
        itemId,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "use"],
      });
    }

    const resolved = await prepareVaultExecReferenceSecrets(
      {
        agentId: "worker-a",
        sessionKey: "agent:worker-a:test:node-exec",
        workspaceRoot: root,
        runtimeIdentity: "sidekick-node:paired-1",
        itemIds: [apiKeyItem.id, privateKeyItem.id],
      },
      { getService: async () => service },
    );

    expect(resolved.values.get(apiKeyItem.id)).toBe(SYNTHETIC_TOKEN_43);
    expect(resolved.values.get(privateKeyItem.id)).toBe(privateKeyRaw);
    expect((await store.getMaterial(apiKeyItem.id)).toString("utf8")).toBe(`${SYNTHETIC_TOKEN_43}\r\n`);
  });

  it("routes every VaultService material read through #readMaterial except the three raw-storage methods", () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, "service.ts"), "utf8");
    const lines = source.split("\n");
    const rawStoreCallMethods: string[] = [];
    let currentMethod = "<top-level>";
    for (const line of lines) {
      const methodMatch = /^  (?:async\s+\*\s*|async\s+)?(#?[A-Za-z0-9_]+)\s*\(/u.exec(line);
      if (methodMatch) {
        currentMethod = methodMatch[1];
      }
      if (line.includes("this.#store.getMaterial(")) {
        rawStoreCallMethods.push(currentMethod);
      }
    }
    expect(rawStoreCallMethods.toSorted()).toEqual([
      "#readMaterial",
      "exportItemsForBackup",
      "updateItemMetadata",
      "updateItemMetadataIfVersion",
    ]);
  });
});
