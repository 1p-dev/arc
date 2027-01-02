import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVaultAgentContext } from "./access.js";
import { toBrokerRegistration } from "./broker-control.js";
import {
  prepareVaultExecReferenceSecrets,
  prepareVaultExecReferenceUse,
  prepareVaultExecUse,
  releaseVaultExecUse,
} from "./exec-use.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultService, type VaultOpenedUseSession } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultHttpUsePolicy } from "./types.js";
import { DEFAULT_VAULT_USE_ABSOLUTE_TIMEOUT_MS, DEFAULT_VAULT_USE_IDLE_TIMEOUT_MS } from "./use-policy.js";
import { VaultUseSessionError } from "./use-sessions.js";

const T0 = 1_798_500_000_000;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

// Mirrors services/vault/internal/contract/types.go ceilings.
const BROKER_MAX_IDLE_TIMEOUT_MS = 30 * MINUTE_MS;
const BROKER_MAX_ABSOLUTE_TIMEOUT_MS = 24 * HOUR_MS;

const operatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-1",
  projectId: "project-a",
  sessionKey: "operator-session",
  runtimeIdentity: "uid:1000",
  consumer: "operator-ui",
  purpose: "vault management",
});

const globalOperatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-1",
  sessionKey: "operator-session",
  runtimeIdentity: "uid:1000",
  consumer: "operator-ui",
  purpose: "vault management",
});

const proxyPolicy: VaultHttpUsePolicy = {
  protocol: "http",
  transport: "proxy",
  scheme: "https",
  host: "api.example.test",
  port: 443,
  methods: ["GET"],
  pathPrefixes: ["/v1/"],
  injection: { type: "bearer" },
  envAliases: ["EXAMPLE_API_KEY"],
  allowPrivateNetwork: false,
  allowSameOriginRedirects: false,
  maxRequestBytes: 1024,
  maxResponseBytes: 4096,
  responseMode: "full",
};

describe("prepareVaultExecReferenceUse session lifetime", () => {
  let root: string;
  let workspaceRoot: string;
  let dbPath: string;
  let store: VaultStore;
  let service: VaultService;
  let clock: number;

  function setClock(value: number): void {
    clock = value;
    vi.setSystemTime(new Date(value));
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setClock(T0);
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-exec-use-lifetime-"));
    workspaceRoot = path.join(root, "workspace");
    fs.mkdirSync(workspaceRoot, { recursive: true });
    dbPath = path.join(root, "vault.db");
    store = new VaultStore({
      dbPath,
      now: () => clock,
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function seedGrantedItem(): Promise<{ itemId: string; grantId: string }> {
    const item = await service.createItem(operatorContext(), {
      metadata: { kind: "api-key", title: "Long Command Key", tags: [], aliases: [] },
      material: Buffer.from("long-command-fixture-value"), // secret-scan-ok
    });
    const grant = await service.grantItem(globalOperatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: null,
      actions: ["discover", "use"],
    });
    return { itemId: item.id, grantId: grant.id };
  }

  function createBrokerCapture() {
    const registered: Array<{ opened: VaultOpenedUseSession; context: VaultAuthorizationContext }> = [];
    const revoked: Array<{ scope: "session" | "binding" | "item"; id: string }> = [];
    return {
      registered,
      revoked,
      broker: {
        register: vi.fn(async (opened: VaultOpenedUseSession, context: VaultAuthorizationContext) => {
          registered.push({ opened, context });
        }),
        revoke: vi.fn(async (scope: "session" | "binding" | "item", id: string) => {
          revoked.push({ scope, id });
          return 1;
        }),
      },
    };
  }

  it("allows a command to first use its vault reference after waiting 8 minutes", async () => {
    const { itemId } = await seedGrantedItem();
    const { registered, broker } = createBrokerCapture();

    const prepared = await prepareVaultExecReferenceUse(
      {
        itemIds: [itemId],
        command: `sleep 480; player-one-vault env K=vault:{${itemId}} true`,
        agentId: "worker-a",
        mainAgentId: "main",
        sessionKey: "agent:worker-a:main",
        workspaceRoot,
        workdir: workspaceRoot,
        runtimeIdentity: "uid:1000",
      },
      { getService: async () => service, broker },
    );

    const entry = registered[0];
    const capabilities = JSON.parse(prepared.environment.PLAYER_ONE_VAULT_REF_CAPABILITIES ?? "{}") as Record<
      string,
      string
    >;
    const capability = capabilities[itemId];

    setClock(T0 + 8 * MINUTE_MS);

    expect(entry.opened.session.idleExpiresAt).toBeGreaterThan(clock);
    expect(entry.opened.session.expiresAt).toBeGreaterThan(clock);
    expect(entry.opened.binding.expiresAt).toBeGreaterThan(clock);

    const authorized = await service.authorizeUseSession(capability, entry.context);
    expect(authorized.material.toString("utf8")).toBe("long-command-fixture-value");
    authorized.material.fill(0);
  });

  it("allows a command to use its vault reference again after 20 minutes", async () => {
    const { itemId } = await seedGrantedItem();
    const { registered, broker } = createBrokerCapture();

    const prepared = await prepareVaultExecReferenceUse(
      {
        itemIds: [itemId],
        command: `player-one-vault env K=vault:{${itemId}} step1; sleep 1200; player-one-vault env K=vault:{${itemId}} step2`,
        agentId: "worker-a",
        mainAgentId: "main",
        sessionKey: "agent:worker-a:main",
        workspaceRoot,
        workdir: workspaceRoot,
        runtimeIdentity: "uid:1000",
      },
      { getService: async () => service, broker },
    );

    const entry = registered[0];
    const capabilities = JSON.parse(prepared.environment.PLAYER_ONE_VAULT_REF_CAPABILITIES ?? "{}") as Record<
      string,
      string
    >;
    const capability = capabilities[itemId];

    setClock(T0 + 1 * MINUTE_MS);
    const first = await service.authorizeUseSession(capability, entry.context);
    first.material.fill(0);

    setClock(T0 + 20 * MINUTE_MS);
    expect(entry.opened.session.expiresAt).toBeGreaterThan(clock);
    expect(entry.opened.binding.expiresAt).toBeGreaterThan(clock);
    expect(T0 + 1 * MINUTE_MS + entry.opened.binding.idleTimeoutMs).toBeGreaterThan(clock);

    const second = await service.authorizeUseSession(capability, entry.context);
    expect(second.material.toString("utf8")).toBe("long-command-fixture-value");
    second.material.fill(0);

    // The second use extends the idle window again within the absolute ceiling.
    setClock(T0 + 45 * MINUTE_MS);
    const third = await service.authorizeUseSession(capability, entry.context);
    expect(third.material.toString("utf8")).toBe("long-command-fixture-value");
    third.material.fill(0);
  });

  it("still closes the session at once when the command ends or loses its grant", async () => {
    const { itemId, grantId } = await seedGrantedItem();
    const { registered, revoked, broker } = createBrokerCapture();

    const prepared = await prepareVaultExecReferenceUse(
      {
        itemIds: [itemId],
        command: `player-one-vault env K=vault:{${itemId}} true`,
        agentId: "worker-a",
        mainAgentId: "main",
        sessionKey: "agent:worker-a:main",
        workspaceRoot,
        workdir: workspaceRoot,
        runtimeIdentity: "uid:1000",
      },
      { getService: async () => service, broker },
    );

    const entry = registered[0];
    const capability = (
      JSON.parse(prepared.environment.PLAYER_ONE_VAULT_REF_CAPABILITIES ?? "{}") as Record<string, string>
    )[itemId];

    await releaseVaultExecUse(
      {
        sessionIds: prepared.sessionIds ?? [prepared.sessionId],
        agentId: "worker-a",
        sessionKey: "agent:worker-a:main",
        workspaceRoot,
        workdir: workspaceRoot,
        runtimeIdentity: "uid:1000",
      },
      { getService: async () => service, broker },
    );
    expect(revoked).toEqual([{ scope: "session", id: prepared.sessionId }]);
    await expect(service.authorizeUseSession(capability, entry.context)).rejects.toThrow(/invalid or released/i);

    // Open a second session and revoke the durable grant while it is running.
    setClock(T0 + 1_000);
    const second = await prepareVaultExecReferenceUse(
      {
        itemIds: [itemId],
        command: `player-one-vault env K=vault:{${itemId}} true`,
        agentId: "worker-a",
        mainAgentId: "main",
        sessionKey: "agent:worker-a:main",
        workspaceRoot,
        workdir: workspaceRoot,
        runtimeIdentity: "uid:1000",
      },
      { getService: async () => service, broker },
    );
    const secondEntry = registered[1];
    const secondCap = (
      JSON.parse(second.environment.PLAYER_ONE_VAULT_REF_CAPABILITIES ?? "{}") as Record<string, string>
    )[itemId];

    await service.revokeGrant(globalOperatorContext(), grantId);
    await expect(service.authorizeUseSession(secondCap, secondEntry.context)).rejects.toThrow(/invalid or released/i);
  });

  it("stays bounded within the broker contract ceilings so no session or binding lasts forever", async () => {
    const { itemId } = await seedGrantedItem();
    const { registered, broker } = createBrokerCapture();

    const prepared = await prepareVaultExecReferenceUse(
      {
        itemIds: [itemId],
        command: `player-one-vault env K=vault:{${itemId}} true`,
        agentId: "worker-a",
        mainAgentId: "main",
        sessionKey: "agent:worker-a:main",
        workspaceRoot,
        workdir: workspaceRoot,
        runtimeIdentity: "uid:1000",
      },
      { getService: async () => service, broker },
    );

    const entry = registered[0];
    const capability = (
      JSON.parse(prepared.environment.PLAYER_ONE_VAULT_REF_CAPABILITIES ?? "{}") as Record<string, string>
    )[itemId];
    const wireFrame = toBrokerRegistration(entry.opened.session, entry.opened.binding, 1000);

    expect(wireFrame.binding.idleTimeoutMs).toBeGreaterThan(8 * MINUTE_MS);
    expect(wireFrame.binding.idleTimeoutMs).toBeLessThanOrEqual(BROKER_MAX_IDLE_TIMEOUT_MS);
    expect(wireFrame.binding.absoluteTimeoutMs).toBeGreaterThan(20 * MINUTE_MS);
    expect(wireFrame.binding.absoluteTimeoutMs).toBeLessThanOrEqual(BROKER_MAX_ABSOLUTE_TIMEOUT_MS);
    expect(wireFrame.binding.expiresAt).toBe(T0 + wireFrame.binding.absoluteTimeoutMs);
    expect(wireFrame.session.expiresAt).toBeLessThanOrEqual(wireFrame.binding.expiresAt!);

    // Past the idle ceiling without use, both the session and the SQLite binding expire.
    setClock(T0 + wireFrame.binding.idleTimeoutMs);
    await expect(service.authorizeUseSession(capability, entry.context)).rejects.toMatchObject({
      name: VaultUseSessionError.name,
      reason: "session_expired",
    });
    expect(store.getUseBinding(entry.opened.binding.id)).toMatchObject({
      revokedReason: "expired_idle",
    });
  });

  it("still enforces the 24-hour absolute ceiling even under steady use", async () => {
    const { itemId } = await seedGrantedItem();
    const { registered, broker } = createBrokerCapture();

    const prepared = await prepareVaultExecReferenceUse(
      {
        itemIds: [itemId],
        command: `player-one-vault env K=vault:{${itemId}} true`,
        agentId: "worker-a",
        mainAgentId: "main",
        sessionKey: "agent:worker-a:main",
        workspaceRoot,
        workdir: workspaceRoot,
        runtimeIdentity: "uid:1000",
      },
      { getService: async () => service, broker },
    );

    const entry = registered[0];
    const capability = (
      JSON.parse(prepared.environment.PLAYER_ONE_VAULT_REF_CAPABILITIES ?? "{}") as Record<string, string>
    )[itemId];

    // Keep the idle clock alive across the whole 24-hour window.
    for (let elapsed = 20 * MINUTE_MS; elapsed < BROKER_MAX_ABSOLUTE_TIMEOUT_MS; elapsed += 20 * MINUTE_MS) {
      setClock(T0 + elapsed);
      const authorized = await service.authorizeUseSession(capability, entry.context);
      authorized.material.fill(0);
    }

    setClock(T0 + BROKER_MAX_ABSOLUTE_TIMEOUT_MS);
    await expect(service.authorizeUseSession(capability, entry.context)).rejects.toMatchObject({
      name: VaultUseSessionError.name,
      reason: "session_expired",
    });
    expect(store.getUseBinding(entry.opened.binding.id)).toMatchObject({
      revokedReason: "expired_absolute",
    });
  });

  it("keeps the default 5-minute and 15-minute limits for paired-computer and HTTP proxy callers", async () => {
    const { itemId } = await seedGrantedItem();
    const { registered, broker } = createBrokerCapture();

    // Paired-computer reference resolution keeps today's default limits.
    const nodePrepared = await prepareVaultExecReferenceSecrets(
      {
        itemIds: [itemId],
        agentId: "worker-a",
        sessionKey: "agent:worker-a:main",
        workspaceRoot,
        runtimeIdentity: "sidekick-node:mac-1",
      },
      { getService: async () => service },
    );
    expect(nodePrepared.sessionIds).toHaveLength(1);
    const nodeBindings = store.listUseBindings({ itemId, activeOnly: true });
    expect(nodeBindings).toHaveLength(1);
    expect(nodeBindings[0]).toMatchObject({
      idleTimeoutMs: DEFAULT_VAULT_USE_IDLE_TIMEOUT_MS,
      absoluteTimeoutMs: DEFAULT_VAULT_USE_ABSOLUTE_TIMEOUT_MS,
    });

    // HTTP compatibility proxy binding keeps today's default limits.
    const requestedProxy = await service.requestUse(
      createVaultAgentContext(
        {
          agentId: "worker-a",
          sessionKey: "agent:worker-a:main",
          workspaceDir: workspaceRoot,
        },
        {
          consumer: "exec",
          purpose: "run a proxy command",
        },
      ),
      { itemId, policy: proxyPolicy },
    );
    await prepareVaultExecUse(
      {
        bindingId: requestedProxy.binding.id,
        agentId: "worker-a",
        sessionKey: "agent:worker-a:main",
        workspaceRoot,
        workdir: workspaceRoot,
        runtimeIdentity: "uid:1000",
      },
      { getService: async () => service, broker },
    );
    expect(registered[0].opened.binding).toMatchObject({
      idleTimeoutMs: DEFAULT_VAULT_USE_IDLE_TIMEOUT_MS,
      absoluteTimeoutMs: DEFAULT_VAULT_USE_ABSOLUTE_TIMEOUT_MS,
    });
  });
});
