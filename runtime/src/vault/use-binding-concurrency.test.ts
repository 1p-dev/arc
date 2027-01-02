import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareVaultExecReferenceUse } from "./exec-use.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultAccessDeniedError, VaultService, type VaultOpenedUseSession } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultHttpUsePolicy } from "./types.js";

const T0 = 1_798_510_000_000;
const MINUTE_MS = 60 * 1000;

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

const httpPolicy: VaultHttpUsePolicy = {
  protocol: "http",
  transport: "structured",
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

describe("concurrent vault use bindings and session invalidation", () => {
  let root: string;
  let workspaceRoot: string;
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
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-binding-concurrency-"));
    workspaceRoot = path.join(root, "workspace");
    fs.mkdirSync(workspaceRoot, { recursive: true });
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      now: () => clock,
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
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

  async function seedItemForAgents(agents: string[]): Promise<{
    itemId: string;
    grants: Map<string, string>;
  }> {
    const item = await service.createItem(operatorContext(), {
      metadata: { kind: "api-key", title: "Shared Command Key", tags: [], aliases: [] },
      material: Buffer.from("concurrent-fixture-secret"), // secret-scan-ok
    });
    const grants = new Map<string, string>();
    for (const agentId of agents) {
      const grant = await service.grantItem(globalOperatorContext(), {
        itemId: item.id,
        principalType: "agent",
        principalId: agentId,
        projectId: null,
        actions: ["discover", "use"],
      });
      grants.set(agentId, grant.id);
    }
    return { itemId: item.id, grants };
  }

  async function startCommand(agentId: string, itemId: string) {
    const registered: Array<{ opened: VaultOpenedUseSession; context: VaultAuthorizationContext }> = [];
    const prepared = await prepareVaultExecReferenceUse(
      {
        itemIds: [itemId],
        command: `player-one-vault env K=vault:{${itemId}} true`,
        agentId,
        mainAgentId: "main",
        sessionKey: `agent:${agentId}:main`,
        workspaceRoot,
        workdir: workspaceRoot,
        runtimeIdentity: "uid:1000",
      },
      {
        getService: async () => service,
        broker: {
          register: vi.fn(async (opened: VaultOpenedUseSession, context: VaultAuthorizationContext) => {
            registered.push({ opened, context });
          }),
          revoke: vi.fn(async () => 1),
        },
      },
    );
    const entry = registered[0];
    const capability = (
      JSON.parse(prepared.environment.PLAYER_ONE_VAULT_REF_CAPABILITIES ?? "{}") as Record<string, string>
    )[itemId];
    return { prepared, entry, capability };
  }

  it("keeps a waiting command's session valid when the same agent starts another command on the same item", async () => {
    const { itemId } = await seedItemForAgents(["worker-a"]);

    const commandA = await startCommand("worker-a", itemId);

    // Command B starts later, so requestUse mints a fresh command binding.
    setClock(T0 + 2 * MINUTE_MS);
    const commandB = await startCommand("worker-a", itemId);
    expect(commandB.entry.opened.binding.id).not.toBe(commandA.entry.opened.binding.id);

    setClock(T0 + 4 * MINUTE_MS);
    const authorizedA = await service.authorizeUseSession(commandA.capability, commandA.entry.context);
    expect(authorizedA.material.toString("utf8")).toBe("concurrent-fixture-secret");
    authorizedA.material.fill(0);

    const authorizedB = await service.authorizeUseSession(commandB.capability, commandB.entry.context);
    expect(authorizedB.material.toString("utf8")).toBe("concurrent-fixture-secret");
    authorizedB.material.fill(0);
  });

  it("keeps a waiting command's session valid when another granted agent starts a command on the same item", async () => {
    const { itemId } = await seedItemForAgents(["worker-a", "worker-b"]);

    const commandA = await startCommand("worker-a", itemId);

    setClock(T0 + 2 * MINUTE_MS);
    const commandB = await startCommand("worker-b", itemId);

    setClock(T0 + 5 * MINUTE_MS);
    const authorizedA = await service.authorizeUseSession(commandA.capability, commandA.entry.context);
    expect(authorizedA.material.toString("utf8")).toBe("concurrent-fixture-secret");
    authorizedA.material.fill(0);

    const authorizedB = await service.authorizeUseSession(commandB.capability, commandB.entry.context);
    expect(authorizedB.material.toString("utf8")).toBe("concurrent-fixture-secret");
    authorizedB.material.fill(0);
  });

  it("keeps a running session valid when an explicit use binding is created for another allowed use", async () => {
    const { itemId } = await seedItemForAgents(["worker-a", "worker-b"]);

    const commandA = await startCommand("worker-a", itemId);

    await service.createUseBinding(operatorContext(), {
      itemId,
      projectId: "project-a",
      principalType: "agent",
      principalId: "worker-b",
      consumer: "player-one-use",
      purpose: "read records",
      policy: httpPolicy,
    });

    const authorizedA = await service.authorizeUseSession(commandA.capability, commandA.entry.context);
    expect(authorizedA.material.toString("utf8")).toBe("concurrent-fixture-secret");
    authorizedA.material.fill(0);
  });

  it("invalidates only the stale session without cutting off another valid session on the same item", async () => {
    const { itemId } = await seedItemForAgents(["worker-a"]);
    // Worker B holds a time-limited grant that expires before the session idle window.
    await service.grantItem(globalOperatorContext(), {
      itemId,
      principalType: "agent",
      principalId: "worker-b",
      projectId: null,
      actions: ["discover", "use"],
      expiresAt: T0 + 60_000,
    });

    const commandA = await startCommand("worker-a", itemId);
    const commandB = await startCommand("worker-b", itemId);

    // Worker B's grant expires; its session fails as stale and is removed, while Worker A stays valid.
    setClock(T0 + 60_000);
    await expect(service.authorizeUseSession(commandB.capability, commandB.entry.context)).rejects.toMatchObject({
      name: VaultAccessDeniedError.name,
      reason: "session_stale",
    });
    await expect(service.authorizeUseSession(commandB.capability, commandB.entry.context)).rejects.toThrow(
      /invalid or released/i,
    );

    const authorizedA = await service.authorizeUseSession(commandA.capability, commandA.entry.context);
    expect(authorizedA.material.toString("utf8")).toBe("concurrent-fixture-secret");
    authorizedA.material.fill(0);
  });

  it("still ends running sessions at once when a grant is taken away", async () => {
    const { itemId, grants } = await seedItemForAgents(["worker-a"]);
    const commandA = await startCommand("worker-a", itemId);

    await service.revokeGrant(globalOperatorContext(), grants.get("worker-a")!);

    await expect(service.authorizeUseSession(commandA.capability, commandA.entry.context)).rejects.toThrow(
      /invalid or released/i,
    );
  });

  it("still ends running sessions at once when access is narrowed by a deny grant", async () => {
    const { itemId } = await seedItemForAgents(["worker-a"]);
    const commandA = await startCommand("worker-a", itemId);

    await service.grantItem(globalOperatorContext(), {
      itemId,
      principalType: "agent",
      principalId: "worker-a",
      projectId: null,
      effect: "deny",
      actions: ["use"],
    });

    await expect(service.authorizeUseSession(commandA.capability, commandA.entry.context)).rejects.toThrow(
      /invalid or released/i,
    );
  });

  it("still ends running sessions at once when the binding is revoked", async () => {
    const { itemId } = await seedItemForAgents(["worker-a"]);
    const commandA = await startCommand("worker-a", itemId);

    await service.revokeUseBinding(operatorContext(), commandA.entry.opened.binding.id);

    await expect(service.authorizeUseSession(commandA.capability, commandA.entry.context)).rejects.toThrow(
      /invalid or released/i,
    );
  });

  it("ends only the revoked binding's sessions while keeping sibling bindings' running sessions active", async () => {
    const { itemId } = await seedItemForAgents(["worker-a", "worker-b"]);
    const commandA = await startCommand("worker-a", itemId);
    const commandB = await startCommand("worker-b", itemId);
    const epochBefore = (await store.getItem(itemId))?.policyEpoch;

    const revoked = await service.revokeUseBinding(operatorContext(), commandB.entry.opened.binding.id);

    expect(revoked.revision).toBe(commandB.entry.opened.binding.revision + 1);
    expect((await store.getItem(itemId))?.policyEpoch).toBe(epochBefore);
    await expect(service.authorizeUseSession(commandB.capability, commandB.entry.context)).rejects.toThrow(
      /invalid or released/i,
    );
    const authorizedA = await service.authorizeUseSession(commandA.capability, commandA.entry.context);
    expect(authorizedA.material.toString("utf8")).toBe("concurrent-fixture-secret");
  });

  it("keeps a running command's session active when revokeIdleUseBindings revokes sibling idle bindings", async () => {
    const { itemId } = await seedItemForAgents(["worker-a", "worker-b"]);
    const running = await startCommand("worker-a", itemId);
    const finished = await startCommand("worker-b", itemId);

    expect(service.releaseUseSession(finished.entry.context, finished.entry.opened.session.id)).toBe(true);

    const outcome = await service.revokeIdleUseBindings(operatorContext(), itemId);

    expect(outcome.revoked.map((binding) => binding.id)).toEqual([finished.entry.opened.binding.id]);
    expect(outcome.keptForLiveSessions.map((binding) => binding.id)).toEqual([running.entry.opened.binding.id]);
    const authorized = await service.authorizeUseSession(running.capability, running.entry.context);
    expect(authorized.material.toString("utf8")).toBe("concurrent-fixture-secret");
  });

  it("still ends running sessions at once when the item access mode changes", async () => {
    const { itemId } = await seedItemForAgents(["worker-a"]);
    const commandA = await startCommand("worker-a", itemId);

    await service.setItemAccessMode(operatorContext(), itemId, "operator-managed");

    await expect(service.authorizeUseSession(commandA.capability, commandA.entry.context)).rejects.toThrow(
      /invalid or released/i,
    );
  });

  it("still ends running sessions at once when the item gets a new version", async () => {
    const { itemId } = await seedItemForAgents(["worker-a"]);
    const commandA = await startCommand("worker-a", itemId);

    await service.replaceItem(operatorContext(), itemId, {
      metadata: { kind: "api-key", title: "Shared Command Key", tags: [], aliases: [] },
      material: Buffer.from("rotated-fixture-secret"), // secret-scan-ok
    });

    await expect(service.authorizeUseSession(commandA.capability, commandA.entry.context)).rejects.toThrow(
      /invalid or released/i,
    );
  });

  it("still ends running sessions at once when the item is deleted", async () => {
    const { itemId } = await seedItemForAgents(["worker-a"]);
    const commandA = await startCommand("worker-a", itemId);

    await service.deleteItem(operatorContext(), itemId, { force: true });

    await expect(service.authorizeUseSession(commandA.capability, commandA.entry.context)).rejects.toThrow(
      /invalid or released/i,
    );
  });
});
