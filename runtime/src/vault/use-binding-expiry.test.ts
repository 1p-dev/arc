import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockedLogger = vi.hoisted(() => {
  const logger = {
    subsystem: "vault",
    isEnabled: vi.fn(() => true),
    trace: vi.fn<(message: string) => void>(),
    debug: vi.fn<(message: string) => void>(),
    info: vi.fn<(message: string) => void>(),
    warn: vi.fn<(message: string) => void>(),
    error: vi.fn<(message: string) => void>(),
    fatal: vi.fn<(message: string) => void>(),
    raw: vi.fn<(message: string) => void>(),
    child: vi.fn(() => logger),
  };
  return logger;
});

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => mockedLogger,
}));

import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultAccessDeniedError, VaultItemInUseError, VaultService } from "./service.js";
import { clearKeptUseBindingNoticesForTests, VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultHttpUsePolicy, VaultUsePolicy } from "./types.js";

/**
 * The shakedown's own numbers (finding F13): the `exec` binding found still
 * active twelve days after it was minted declared a 5-minute idle and a
 * 15-minute absolute timeout.
 */
const IDLE_MS = 5 * 60 * 1000;
const ABSOLUTE_MS = 15 * 60 * 1000;
const TWELVE_DAYS_MS = 12 * 24 * 60 * 60 * 1000;
const T0 = 1_787_466_993_293;

/** The shape the leaked binding carried, and the shape exec re-mints per invocation. */
const commandPolicy: VaultUsePolicy = { protocol: "command" };

/** The shape a compiled Flowdown artefact pins by id in its manifest. */
const sealedPolicy: VaultHttpUsePolicy = {
  protocol: "http",
  transport: "structured",
  scheme: "https",
  host: "api.example.test",
  port: 443,
  methods: ["GET"],
  pathPrefixes: ["/v1/charges"],
  injection: { type: "bearer" },
  envAliases: ["EXAMPLE_API_KEY"],
  allowPrivateNetwork: false,
  allowSameOriginRedirects: false,
  maxRequestBytes: 1_048_576,
  maxResponseBytes: 4_194_304,
  responseMode: "full",
};

/**
 * The shape the ACP harnesses persist in configuration
 * (extensions/acpx/src/config.ts:107) and reopen on every session.
 */
const proxyPolicy: VaultHttpUsePolicy = { ...sealedPolicy, transport: "proxy" };

const mainContext = (): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "main",
  agentId: "main",
  projectId: "project-a",
  sessionKey: "main-session",
  runtimeIdentity: "uid:gateway",
  consumer: "agent-tool",
  purpose: "vault management",
  mainAgent: true,
});

const workerContext = (overrides: Partial<VaultAuthorizationContext> = {}): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "worker-session",
  runtimeIdentity: "uid:22001",
  consumer: "exec",
  purpose: "run agent-authored commands with vault references",
  ...overrides,
});

describe("vault use binding lifetime", () => {
  let root: string;
  let dbPath: string;
  let store: VaultStore;
  let clock: number;

  const now = () => clock;

  /**
   * The store takes an injected clock; the service reads `Date.now()` directly
   * (service.ts:1662 and :1016). Both must move together or a pin passes for
   * the wrong reason, so one helper drives both. Only Date is faked -- faking
   * timers as well would hang anything that waits on a real one.
   */
  function setClock(value: number): void {
    clock = value;
    vi.setSystemTime(new Date(value));
  }

  /** A second connection, so a pin can read the row exactly as it sits on disk. */
  function readRow(id: string): Record<string, unknown> {
    const sqlite = requireNodeSqlite();
    const db = new sqlite.DatabaseSync(dbPath);
    try {
      return db.prepare("SELECT * FROM vault_use_bindings WHERE id = ?").get(id) as Record<string, unknown>;
    } finally {
      db.close();
    }
  }

  function newStore(): VaultStore {
    return new VaultStore({
      dbPath,
      now,
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
  }

  async function createItem(service: VaultService, title = "Example"): Promise<string> {
    const item = await service.createItem(mainContext(), {
      metadata: { kind: "api-key", title, tags: [], aliases: [] },
      material: Buffer.from("not-a-real-secret"), // secret-scan-ok
    });
    return item.id;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setClock(T0);
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-binding-expiry-"));
    dbPath = path.join(root, "vault.db");
    store = newStore();
    clearKeptUseBindingNoticesForTests();
    mockedLogger.info.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    clearKeptUseBindingNoticesForTests();
  });

  async function seedItem(): Promise<{ service: VaultService; itemId: string }> {
    const service = new VaultService({ store });
    await service.initialize();
    const itemId = await createItem(service);
    return { service, itemId };
  }

  function addBinding(
    itemId: string,
    overrides: {
      policy?: VaultUsePolicy;
      idleTimeoutMs?: number;
      absoluteTimeoutMs?: number;
      expiresAt?: number;
      consumer?: string;
    } = {},
  ) {
    return store.addUseBinding({
      itemId,
      projectId: "project-a",
      principalType: "agent",
      principalId: "worker-a",
      consumer: overrides.consumer ?? "exec",
      purpose: "run agent-authored commands with vault references",
      policy: overrides.policy ?? commandPolicy,
      idleTimeoutMs: overrides.idleTimeoutMs ?? IDLE_MS,
      absoluteTimeoutMs: overrides.absoluteTimeoutMs ?? ABSOLUTE_MS,
      ...(overrides.expiresAt === undefined ? {} : { expiresAt: overrides.expiresAt }),
    });
  }

  describe("the enforced population", () => {
    it("stores the absolute bound as the binding's own expiry when it is created", async () => {
      const { itemId } = await seedItem();

      const binding = addBinding(itemId);
      expect(binding.createdAt).toBe(T0);
      expect(binding.expiresAt).toBe(T0 + ABSOLUTE_MS);
      expect(readRow(binding.id).expires_at).toBe(T0 + ABSOLUTE_MS);

      // A caller-supplied expiry that is SHORTER still wins: the stored value is
      // the minimum of the two, never a widening.
      const shorter = addBinding(itemId, { expiresAt: T0 + 60_000 });
      expect(shorter.expiresAt).toBe(T0 + 60_000);
    });

    it("expires a binding at its absolute timeout and records the reason", async () => {
      const { itemId } = await seedItem();
      // Equal timeouts isolate the absolute bound: idle can never fire first.
      const binding = addBinding(itemId, { idleTimeoutMs: ABSOLUTE_MS, absoluteTimeoutMs: ABSOLUTE_MS });

      setClock(T0 + ABSOLUTE_MS - 1);
      expect(store.listUseBindings({ itemId, activeOnly: true })).toEqual([
        expect.objectContaining({ id: binding.id, revokedAt: undefined }),
      ]);

      setClock(T0 + ABSOLUTE_MS);
      expect(store.listUseBindings({ itemId, activeOnly: true })).toEqual([]);
      expect(store.getUseBinding(binding.id)).toMatchObject({
        id: binding.id,
        revokedAt: T0 + ABSOLUTE_MS,
        revokedReason: "expired_absolute",
        revision: binding.revision + 1,
      });
    });

    it("expires a binding at its idle timeout when it is never used", async () => {
      const { itemId } = await seedItem();
      const binding = addBinding(itemId);

      setClock(T0 + IDLE_MS - 1);
      expect(store.listUseBindings({ itemId, activeOnly: true })).toHaveLength(1);

      setClock(T0 + IDLE_MS);
      expect(store.listUseBindings({ itemId, activeOnly: true })).toEqual([]);
      // Idle fired first, and the row says so rather than blaming the absolute
      // bound that had not yet arrived.
      expect(store.getUseBinding(binding.id)).toMatchObject({
        revokedAt: T0 + IDLE_MS,
        revokedReason: "expired_idle",
      });
      expect(readRow(binding.id).expires_at).toBe(T0 + ABSOLUTE_MS);
    });

    it("a use before the idle limit extends the binding", async () => {
      const { itemId } = await seedItem();
      const binding = addBinding(itemId, { idleTimeoutMs: IDLE_MS, absoluteTimeoutMs: 60 * 60 * 1000 });

      setClock(T0 + IDLE_MS - 1_000);
      store.touchUseBinding(binding.id);
      expect(store.getUseBinding(binding.id)?.lastUsedAt).toBe(T0 + IDLE_MS - 1_000);

      // Past the instant the binding would have died had it never been used --
      // the control that the extension is real and not just a slack window.
      setClock(T0 + IDLE_MS);
      expect(store.listUseBindings({ itemId, activeOnly: true })).toHaveLength(1);

      setClock(T0 + IDLE_MS - 1_000 + IDLE_MS);
      expect(store.listUseBindings({ itemId, activeOnly: true })).toEqual([]);
      expect(store.getUseBinding(binding.id)).toMatchObject({ revokedReason: "expired_idle" });
    });

    it("keeps the absolute bound above any amount of use", async () => {
      const { itemId } = await seedItem();
      const binding = addBinding(itemId, { idleTimeoutMs: 60_000, absoluteTimeoutMs: ABSOLUTE_MS });

      for (let elapsed = 30_000; elapsed < ABSOLUTE_MS; elapsed += 30_000) {
        setClock(T0 + elapsed);
        store.touchUseBinding(binding.id);
        expect(store.listUseBindings({ itemId, activeOnly: true })).toHaveLength(1);
      }

      setClock(T0 + ABSOLUTE_MS);
      expect(store.listUseBindings({ itemId, activeOnly: true })).toEqual([]);
      expect(store.getUseBinding(binding.id)).toMatchObject({
        revokedAt: T0 + ABSOLUTE_MS,
        revokedReason: "expired_absolute",
      });
    });

    it("leaves a binding inside both timeouts byte-for-byte unchanged", async () => {
      const { itemId } = await seedItem();
      const binding = addBinding(itemId);
      const atCreation = readRow(binding.id);

      setClock(T0 + IDLE_MS - 1);
      expect(store.getUseBinding(binding.id)).toMatchObject({ revokedAt: undefined, revision: binding.revision });
      expect(store.listUseBindings({ itemId, activeOnly: true })).toHaveLength(1);
      // A second read writes nothing either: the settle step is idempotent, not
      // a per-read UPDATE.
      expect(readRow(binding.id)).toEqual(atCreation);
    });

    it("computes an existing row's expiry from its own created_at on the first read", async () => {
      const { itemId } = await seedItem();
      // A row exactly as the twelve-day binding sat on the tenant: both timeouts
      // recorded, expires_at NULL, never used. Written by hand because that is
      // the only way to reach the pre-fix shape now that creation stores it.
      const stale = addBinding(itemId);
      const fresh = addBinding(itemId, { consumer: "exec-fresh" });
      const sqlite = requireNodeSqlite();
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        db.prepare("UPDATE vault_use_bindings SET expires_at = NULL, created_at = ? WHERE id = ?").run(
          T0 - TWELVE_DAYS_MS,
          stale.id,
        );
        db.prepare("UPDATE vault_use_bindings SET expires_at = NULL WHERE id = ?").run(fresh.id);
      } finally {
        db.close();
      }

      const settled = store.getUseBinding(stale.id);
      expect(settled).toMatchObject({
        expiresAt: T0 - TWELVE_DAYS_MS + ABSOLUTE_MS,
        revokedAt: T0 - TWELVE_DAYS_MS + IDLE_MS,
        revokedReason: "expired_idle",
      });
      expect(readRow(stale.id).revoked_reason).toBe("expired_idle");

      // Control on the same reader: a row of the identical shape whose own
      // created_at is recent gets the same backfill and stays active, so the
      // verdict above is a reading of that row's age and not a blanket sweep.
      expect(store.getUseBinding(fresh.id)).toMatchObject({
        expiresAt: T0 + ABSOLUTE_MS,
        revokedAt: undefined,
      });
      expect(store.listUseBindings({ itemId, activeOnly: true })).toEqual([expect.objectContaining({ id: fresh.id })]);
    });

    it("re-mints rather than reusing a binding that could only grant a short session", async () => {
      const { service, itemId } = await seedItem();
      const context = workerContext();
      await service.grantItem(mainContext(), {
        itemId,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "use"],
      });

      const first = await service.requestUse(context, { itemId, policy: commandPolicy });
      expect(first.binding.expiresAt).toBe(T0 + ABSOLUTE_MS);

      // Same invocation shape a moment later: the identical live binding is
      // reused exactly as it is today.
      const immediate = await service.requestUse(context, { itemId, policy: commandPolicy });
      expect(immediate.binding.id).toBe(first.binding.id);

      // Two thirds through its life the candidate could only grant a five-minute
      // session where a fresh one grants fifteen, so it is not reused. This is
      // what keeps a long background command from losing authority it has today.
      setClock(T0 + 10 * 60 * 1000);
      const later = await service.requestUse(context, { itemId, policy: commandPolicy });
      expect(later.binding.id).not.toBe(first.binding.id);
      expect(later.binding.expiresAt).toBe(T0 + 10 * 60 * 1000 + ABSOLUTE_MS);
      const opened = await service.openUseSession(context, { bindingId: later.binding.id });
      expect(opened.session.expiresAt).toBe(T0 + 10 * 60 * 1000 + ABSOLUTE_MS);
    });
  });

  describe("the kept population", () => {
    it.each([
      ["http/structured, the shape a compiled flow pins", sealedPolicy],
      ["http/proxy, the shape an ACP harness config pins", proxyPolicy],
    ])("does not expire a %s binding, and leaves its row unchanged", async (_label, policy) => {
      const { itemId } = await seedItem();
      const binding = addBinding(itemId, { policy });
      const atCreation = readRow(binding.id);

      // Creation does not write an expiry for this shape at all.
      expect(binding.expiresAt).toBeUndefined();
      expect(atCreation.expires_at).toBe(null);

      setClock(T0 + TWELVE_DAYS_MS);
      expect(store.listUseBindings({ itemId, activeOnly: true })).toEqual([
        expect.objectContaining({ id: binding.id, revokedAt: undefined }),
      ]);
      expect(store.getUseBinding(binding.id)).toMatchObject({ revokedAt: undefined, revision: binding.revision });
      // Byte-for-byte: no backfill, no revoke, no revision bump. A compiled flow
      // or a configured ACP harness that pinned this id still opens it.
      expect(readRow(binding.id)).toEqual(atCreation);
    });

    it.each([
      ["http/structured", sealedPolicy],
      ["http/proxy", proxyPolicy],
    ])("reports a kept %s binding past its recorded timeouts once per boot", async (policyClass, policy) => {
      const { itemId } = await seedItem();
      const binding = addBinding(itemId, { policy });

      setClock(T0 + IDLE_MS - 1);
      store.listUseBindings({ itemId, activeOnly: true });
      expect(mockedLogger.info).not.toHaveBeenCalled();

      setClock(T0 + TWELVE_DAYS_MS);
      store.listUseBindings({ itemId, activeOnly: true });
      store.getUseBinding(binding.id);
      store.listUseBindings({ itemId, activeOnly: true });

      // Three reads, one line: the notice is per binding per boot, not per read.
      const notices = mockedLogger.info.mock.calls.filter(([message]) => message.includes(binding.id));
      expect(notices).toHaveLength(1);
      // The class is named, so an operator can tell a flow-pinned binding from a
      // harness-pinned one without opening the row.
      expect(notices[0]?.[0]).toBe(
        `sealed binding ${binding.id} (${policyClass}) past its recorded idle timeout; ` +
          "kept by design because a compiled flow or a stored harness configuration may pin it",
      );
    });

    it("names the class through the read openUseSession itself performs", async () => {
      const { service, itemId } = await seedItem();
      await service.grantItem(mainContext(), {
        itemId,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "use"],
      });
      const binding = addBinding(itemId, { policy: proxyPolicy });

      setClock(T0 + TWELVE_DAYS_MS);
      await service.openUseSession(workerContext(), { bindingId: binding.id });

      expect(mockedLogger.info.mock.calls.filter(([message]) => message.includes(binding.id))).toEqual([
        [
          `sealed binding ${binding.id} (http/proxy) past its recorded idle timeout; ` +
            "kept by design because a compiled flow or a stored harness configuration may pin it",
        ],
      ]);
    });

    it.each([
      ["a flow re-opening its sealed manifest binding", sealedPolicy],
      ["an ACP harness re-opening its configured binding", proxyPolicy],
    ])("lets %s still open a session twelve days on", async (_label, policy) => {
      const { service, itemId } = await seedItem();
      await service.grantItem(mainContext(), {
        itemId,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "use"],
      });
      const binding = addBinding(itemId, { policy });
      const context = workerContext();

      // Far past both recorded timeouts, and past the point the enforced class
      // would have died many times over: the run that works today still works.
      setClock(T0 + TWELVE_DAYS_MS);
      await expect(service.getAvailableUseBinding(context, binding.id)).resolves.toMatchObject({ id: binding.id });
      const opened = await service.openUseSession(context, { bindingId: binding.id });
      await expect(service.authorizeUseSession(opened.capability, context)).resolves.toMatchObject({
        binding: { id: binding.id },
      });
      // And the session it grants is still the full length, because nothing
      // clamped it against a binding expiry that was never written.
      expect(opened.session.expiresAt).toBe(T0 + TWELVE_DAYS_MS + ABSOLUTE_MS);
    });

    it("lets a google-workspace connection binding still open a session twelve days on", async () => {
      // The bulk of the http rows on a live tenant -- the mai census of
      // 2026-09-05 found 92 active http bindings and every one carried this
      // consumer. They are minted per use, not pinned: connections/service.ts
      // `prepareUse` calls `requestUse` from a connectionRef resolved at use
      // time, once per exec invocation (bash-tools.exec.ts:904) and once per
      // flow run (artifact-runner.ts:573). So they would survive expiry too --
      // but they are http, so they are kept, and this pins the shape the census
      // actually meets rather than only the two that pin an id.
      const { service, itemId } = await seedItem();
      await service.grantItem(mainContext(), {
        itemId,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "use"],
      });
      const binding = addBinding(itemId, { policy: sealedPolicy, consumer: "google-workspace" });
      const context = workerContext({ consumer: "google-workspace" });

      setClock(T0 + TWELVE_DAYS_MS);
      const opened = await service.openUseSession(context, { bindingId: binding.id });
      await expect(service.authorizeUseSession(opened.capability, context)).resolves.toMatchObject({
        binding: { id: binding.id, consumer: "google-workspace" },
      });
      expect(store.getUseBinding(binding.id)).toMatchObject({ revokedAt: undefined });
    });

    it("still revokes a kept binding on request, and records that reason", async () => {
      const { itemId } = await seedItem();
      const binding = addBinding(itemId, { policy: sealedPolicy });

      // An explicit revoke records no reason: a null reason has always meant
      // "revoked on request", and only an ageing-out sets one.
      const revoked = store.revokeUseBinding(binding.id);
      expect(revoked?.revokedAt).toBe(T0);
      expect(revoked?.revokedReason).toBeUndefined();
      expect(store.listUseBindings({ itemId, activeOnly: true })).toEqual([]);
    });
  });

  describe("through the service", () => {
    it("refuses the broker's use of an expired binding", async () => {
      const { service, itemId } = await seedItem();
      await service.grantItem(mainContext(), {
        itemId,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "use"],
      });
      const binding = addBinding(itemId);
      const context = workerContext();

      const opened = await service.openUseSession(context, { bindingId: binding.id });
      await expect(service.authorizeUseSession(opened.capability, context)).resolves.toMatchObject({
        binding: { id: binding.id },
      });

      setClock(T0 + ABSOLUTE_MS);

      // The binding refusal, unambiguously: both of these read the binding and
      // deny on it.
      await expect(service.openUseSession(context, { bindingId: binding.id })).rejects.toBeInstanceOf(
        VaultAccessDeniedError,
      );
      await expect(service.getAvailableUseBinding(context, binding.id)).rejects.toBeInstanceOf(VaultAccessDeniedError);

      // The session minted while the binding was alive dies at the same instant,
      // because openUseSession derives the session's absolute cap from the
      // binding's. So the session store refuses first and the error is its own
      // ("Vault use session has expired") rather than a vault denial -- the
      // security property holds either way, and asserting the denial type here
      // would be asserting which of two guards happened to win the race.
      await expect(service.authorizeUseSession(opened.capability, context)).rejects.toThrow(/expired|invalid/i);
    });

    it("stops an expired binding blocking the credential's deletion", async () => {
      const { service, itemId } = await seedItem();
      const binding = addBinding(itemId);

      // Control: while it is live the guard fires, which is the behaviour the
      // shakedown met and which must not change.
      await expect(service.listItemReferences(mainContext(), itemId)).resolves.toEqual([
        expect.objectContaining({ referenceId: `use-binding:${binding.id}`, kind: "use-binding" }),
      ]);
      await expect(service.deleteItem(mainContext(), itemId)).rejects.toBeInstanceOf(VaultItemInUseError);

      setClock(T0 + ABSOLUTE_MS);

      await expect(service.listItemReferences(mainContext(), itemId)).resolves.toEqual([]);
      // Unforced: the guard is satisfied rather than bypassed.
      await expect(service.deleteItem(mainContext(), itemId)).resolves.toBeUndefined();
    });

    it("records the broker's use, so a binding in steady use survives its idle window", async () => {
      const { service, itemId } = await seedItem();
      await service.grantItem(mainContext(), {
        itemId,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "use"],
      });
      const binding = addBinding(itemId, { idleTimeoutMs: IDLE_MS, absoluteTimeoutMs: 60 * 60 * 1000 });
      const context = workerContext();

      setClock(T0 + IDLE_MS - 1_000);
      const opened = await service.openUseSession(context, { bindingId: binding.id });
      expect(store.getUseBinding(binding.id)?.lastUsedAt).toBe(clock);

      setClock(T0 + 2 * IDLE_MS - 2_000);
      await service.authorizeUseSession(opened.capability, context);
      expect(store.getUseBinding(binding.id)?.lastUsedAt).toBe(clock);

      // Twice past the point an unused binding would have died.
      expect(store.listUseBindings({ itemId, activeOnly: true })).toHaveLength(1);
    });
  });
});
