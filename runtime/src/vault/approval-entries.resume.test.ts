/**
 * A Vault decision reaches the chat that asked, whether that chat is still in
 * its turn or has ended it.
 *
 * The pending text no longer tells the agent to end its turn (Frank,
 * 2026-11-17), so an agent may carry on with other work and still be mid-turn
 * when the operator decides. These cases pin what then happens: the decision
 * is one turn of its own, run right after the turn that asked (never steered
 * into it, never lost, never twice), behind the request's own entry; and a
 * chat that ended its turn is woken by it at once.
 *
 * Real here: the Vault service and store, the session-input queue and delivery
 * service, and the per-session command lane. Standing in for the gateway: the
 * emitters do what `server.impl.ts` registers (the request entry is written on
 * the session lane, the decision goes to the delivery queue), and a queued
 * turn waits on the session lane as `runEmbeddedPiAgent` does.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { createSessionInputDeliveryService } from "../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { enqueueCommandInLane, resetAllLanes } from "../process/command-queue.js";
import { VAULT_APPROVAL_ENTRY_TYPE, type VaultApprovalEntryEmitters } from "./approval-entries.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

type DeliveryDeps = Parameters<typeof createSessionInputDeliveryService>[0];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Let fire-and-forget emitters and setImmediate kicks run. */
const settle = async () => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const agentContext = (sessionKey: string): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey,
  runtimeIdentity: "uid:22001",
  consumer: "agent-tool",
  purpose: "call the billing API",
});

const ownerContext: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "main",
  agentId: "main",
  projectId: "project-a",
  sessionKey: "agent:main:chat-owner",
  runtimeIdentity: "uid:gateway",
  consumer: "agent-tool",
  purpose: "vault management",
  mainAgent: true,
};

const operatorContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
};

describe("a Vault decision resumes the chat that asked", () => {
  let root: string;
  let vaultStore: VaultStore;
  let closeDb: () => void;
  let delivery: ReturnType<typeof createSessionInputDeliveryService>;
  let vault: VaultService;
  let events: string[];
  let delivered: DeliverSessionInputParams[];
  let trySteer: ReturnType<typeof vi.fn<DeliveryDeps["trySteer"]>>;
  let runTurn: ReturnType<typeof vi.fn<DeliveryDeps["runTurn"]>>;

  beforeEach(async () => {
    events = [];
    delivered = [];
    trySteer = vi.fn<DeliveryDeps["trySteer"]>(() => true);
    // A queued turn is an agent run: it waits on its chat's session lane.
    runTurn = vi.fn<DeliveryDeps["runTurn"]>(async (item, _signal, onDispatchStart) => {
      onDispatchStart();
      await enqueueCommandInLane(resolveSessionLane(item.sessionKey), async () => {
        const input = item.payload.input;
        const decision = input.kind === "system" ? input.data?.decision : undefined;
        events.push(`turn:${typeof decision === "string" ? decision : "none"}`);
      });
    });

    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    closeDb = () => db.close();
    migratePlayerOneDb(db);
    delivery = createSessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      hasPersisted: () => false,
      trySteer,
      runTurn,
      appendFailureNotice: vi.fn(async () => {}),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      pollMs: 60_000,
      retryDelayMs: () => 1,
    });
    delivery.start();

    const emitters: VaultApprovalEntryEmitters = {
      appendPassive: (params) =>
        enqueueCommandInLane(resolveSessionLane(params.sessionKey), async () => {
          events.push(`entry:${String(params.data.event)}`);
        }),
      deliverTurn: async (params) => {
        const request: DeliverSessionInputParams = {
          sessionKey: params.sessionKey,
          idempotencyKey: params.idempotencyKey,
          steerMode: params.steerMode,
          input: {
            kind: "system",
            type: VAULT_APPROVAL_ENTRY_TYPE,
            text: params.input.text,
            severity: params.input.severity,
            rollupKey: params.input.rollupKey,
            modelContextLimit: params.input.modelContextLimit,
            data: params.input.data,
          },
        };
        delivered.push(request);
        delivery.deliver(request);
        await delivery.drainNow();
      },
    };

    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-approval-resume-"));
    vaultStore = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
    vault = new VaultService({ store: vaultStore, approvalEntryEmitters: emitters });
    await vault.initialize();
  });

  afterEach(() => {
    delivery.stop();
    closeDb();
    vaultStore.close();
    fs.rmSync(root, { recursive: true, force: true });
    resetAllLanes();
  });

  async function requestFrom(sessionKey: string): Promise<string> {
    const item = await vault.createItem(ownerContext, {
      metadata: { kind: "api-key", title: "Billing API key", tags: [], aliases: [] },
      material: Buffer.from("secret"),
    });
    await vault.grantItem(ownerContext, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover"],
    });
    const pending = await vault.requestAccess(agentContext(sessionKey), {
      itemId: item.id,
      actions: ["discover", "use"],
      reason: "call the billing API",
    });
    expect(pending.status).toBe("pending");
    return (pending as { request: { id: string } }).request.id;
  }

  it("runs a decision made mid-turn once, right after that turn, behind the request's entry", async () => {
    const chat = "agent:worker-a:mid-turn";
    const asked = deferred();
    const turnEnds = deferred();
    let requestId = "";
    // The agent's turn holds its session lane; its oc_vault call happens
    // inside it, and the agent carries on instead of ending the turn.
    const turn = enqueueCommandInLane(resolveSessionLane(chat), async () => {
      events.push("turn-that-asked:start");
      requestId = await requestFrom(chat);
      asked.resolve();
      await turnEnds.promise;
      events.push("turn-that-asked:end");
    });
    await asked.promise;

    await vault.decideAccessRequest(operatorContext, requestId, { decision: "approve" });
    await settle();

    // Queued, not steered, and not yet run: the turn that asked is still going.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.steerMode).toBe("defer");
    expect(delivered[0]?.input).toMatchObject({ type: VAULT_APPROVAL_ENTRY_TYPE });
    expect(trySteer).not.toHaveBeenCalled();
    expect(events).toEqual(["turn-that-asked:start"]);

    turnEnds.resolve();
    await turn;
    await delivery.waitForIdle();
    await settle();

    expect(events).toEqual(["turn-that-asked:start", "turn-that-asked:end", "entry:requested", "turn:approve"]);
    expect(runTurn).toHaveBeenCalledOnce();
    expect(delivery.deliveryStatus(delivered[0]).status).toBe("processed");

    // A repeat of the same delivery is the same decision: no second turn.
    delivery.deliver(delivered[0]);
    await delivery.drainNow();
    await delivery.waitForIdle();
    expect(runTurn).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.startsWith("turn:"))).toEqual(["turn:approve"]);
  });

  it("wakes a chat that has ended its turn", async () => {
    const chat = "agent:worker-a:ended";
    const requestId = await requestFrom(chat);
    await settle();
    expect(events).toEqual(["entry:requested"]);

    await vault.decideAccessRequest(operatorContext, requestId, { decision: "deny" });
    await delivery.waitForIdle();
    await settle();

    expect(events).toEqual(["entry:requested", "turn:deny"]);
    expect(runTurn).toHaveBeenCalledOnce();
    expect(trySteer).not.toHaveBeenCalled();
  });
});
