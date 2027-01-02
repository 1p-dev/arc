import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultStoredItem } from "./types.js";

const httpUsePolicy = {
  protocol: "http" as const,
  transport: "structured" as const,
  scheme: "https" as const,
  host: "api.example.test",
  port: 443,
  methods: ["GET"],
  pathPrefixes: ["/v1/charges"],
  injection: { type: "bearer" as const },
  envAliases: ["EXAMPLE_API_KEY"],
  allowPrivateNetwork: false,
  allowSameOriginRedirects: false,
  maxRequestBytes: 1_048_576,
  maxResponseBytes: 4_194_304,
  responseMode: "full" as const,
};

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

const operatorContext = (projectId = "project-a"): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId,
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

const workerContext = (overrides: Partial<VaultAuthorizationContext> = {}): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "worker-session",
  runtimeIdentity: "uid:22001",
  consumer: "provider:openai",
  purpose: "chat completion",
  ...overrides,
});

const metadata = (title: string, overrides: Partial<VaultItemMetadata> = {}): VaultItemMetadata => ({
  kind: "api-key",
  title,
  tags: [],
  aliases: [],
  ...overrides,
});

describe("vault service", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-service-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("shows only explicitly shared metadata and keeps use grant-bound", async () => {
    const main = mainContext();
    const named = await service.createItem(main, {
      metadata: metadata("OpenAI release key", {
        description: "Used for production chat",
        tags: ["llm", "production"],
        aliases: ["primary model key"],
      }),
      material: Buffer.from("named-secret"),
    });
    const project = await service.createItem(main, {
      metadata: metadata("Image rendering key", { tags: ["images"] }),
      material: Buffer.from("project-secret"),
    });
    await service.createItem(main, {
      metadata: metadata("Private operator note", { kind: "secure-note" }),
      material: Buffer.from("private-secret"),
    });
    await service.grantItem(main, {
      itemId: named.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    await service.grantItem(main, {
      itemId: project.id,
      principalType: "project",
      principalId: "project-a",
      actions: ["discover", "use"],
    });

    expect(named.projectId).toBe("project-a");
    await expect(service.search(workerContext(), {})).resolves.toHaveLength(2);
    await expect(service.search(workerContext(), { query: "primary model" })).resolves.toEqual([
      expect.objectContaining({ id: named.id, title: "OpenAI release key" }),
    ]);
    await expect(service.search(workerContext(), { tags: ["images"] })).resolves.toEqual([
      expect.objectContaining({ id: project.id }),
    ]);
    await expect(service.search(workerContext(), { query: "Private operator note" })).resolves.toEqual([]);
    await expect(
      service.checkItemAccess(workerContext(), {
        itemId: (await service.search(main, { query: "Private operator note" }))[0].id,
        mode: "use",
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
  });

  it("keeps metadata discovery in the current project unless explicitly shared", async () => {
    const main = mainContext();
    const otherProject = await service.createItem(
      { ...main, projectId: "project-b" },
      {
        metadata: metadata("Other project key"),
        material: Buffer.from("other-project-value"),
      },
    );

    await expect(service.search(workerContext(), { query: "Other project" })).resolves.toEqual([]);
    await service.grantItem(operatorContext("project-b"), {
      itemId: otherProject.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      actions: ["discover"],
    });
    await expect(service.search(workerContext(), { query: "Other project" })).resolves.toEqual([
      expect.objectContaining({ id: otherProject.id, projectId: "project-b" }),
    ]);
  });

  it("lets an operator share an agent across all projects, including future ones", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Shared everywhere key"),
      material: Buffer.from("everywhere-secret"),
    });

    const globalGrant = await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: null,
      actions: ["discover", "use"],
    });
    expect(globalGrant.projectId).toBeUndefined();
    await expect(service.search(workerContext(), { query: "Shared everywhere" })).resolves.toHaveLength(1);
    await expect(
      service.search(workerContext({ projectId: "project-b" }), { query: "Shared everywhere" }),
    ).resolves.toHaveLength(1);
  });

  it("denies a global agent grant from a non-operator", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Home scoped key"),
      material: Buffer.from("home-secret"),
    });

    await expect(
      service.grantItem(main, {
        itemId: item.id,
        principalType: "agent",
        principalId: "worker-a",
        projectId: null,
        actions: ["discover"],
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
  });

  it("fuzzy-ranks generic migrated candidates and pages through the full discoverable list", async () => {
    const main = mainContext();
    const migrated = await service.createItem(main, {
      metadata: metadata("Migrated legacy user-prompt credential", {
        description: "Imported during the encrypted vault upgrade",
        aliases: ["ELEVENLABS_API_KEY"],
        provenance: {
          sourceType: "user-prompt",
          sourceId: "legacy:voice-provider",
          provider: "elevenlabs",
          consumers: ["voice-call"],
        },
      }),
      material: Buffer.from("migrated-voice-value"),
      initialAccess: "project",
    });
    const stripe = await service.createItem(main, {
      metadata: metadata("Stripe billing key"),
      material: Buffer.from("stripe-value"),
      initialAccess: "project",
    });
    const github = await service.createItem(main, {
      metadata: metadata("GitHub automation key"),
      material: Buffer.from("github-value"),
      initialAccess: "project",
    });

    const fuzzy = await service.searchPage(workerContext(), { query: "elevenlabz" });
    expect(fuzzy).toMatchObject({
      total: 1,
      items: [
        expect.objectContaining({
          id: migrated.id,
          createdAt: expect.any(Number),
          updatedAt: expect.any(Number),
          provenance: expect.objectContaining({ provider: "elevenlabs" }),
          match: expect.objectContaining({ fields: expect.arrayContaining(["alias"]) }),
        }),
      ],
    });

    const rankedFirst = await service.searchPage(workerContext(), { query: "key", limit: 2 });
    const rankedSecond = await service.searchPage(workerContext(), {
      query: "key",
      limit: 2,
      cursor: rankedFirst.nextCursor,
    });
    expect(new Set([...rankedFirst.items, ...rankedSecond.items].map((item) => item.id))).toEqual(
      new Set([migrated.id, stripe.id, github.id]),
    );

    const first = await service.searchPage(workerContext(), { limit: 2 });
    const second = await service.searchPage(workerContext(), {
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(first).toMatchObject({ total: 3, nextCursor: expect.any(String) });
    expect(second.total).toBe(3);
    expect(second.nextCursor).toBeUndefined();
    expect(new Set([...first.items, ...second.items].map((item) => item.id))).toEqual(
      new Set([migrated.id, stripe.id, github.id]),
    );
    expect(first.items.some((item) => second.items.some((next) => next.id === item.id))).toBe(false);
  });

  // The providers re-add chat (mai, 2026-11-13): "elevenlabs brave xai grok api
  // key" needed every word on one item, found nothing, and the agent paged
  // through all 165 items instead.
  it("finds several providers in one query with match any, narrows by a name pattern, and never matches a stored value", async () => {
    const main = mainContext();
    const brave = await service.createItem(main, {
      metadata: metadata("Brave Search API key", { provenance: { sourceType: "user-prompt", provider: "brave" } }),
      material: Buffer.from("qqzzvv-brave"),
      initialAccess: "project",
    });
    const eleven = await service.createItem(main, {
      metadata: metadata("ElevenLabs voice credential", {
        description: "The old voice key store's key",
        provenance: { sourceType: "voice-credential", provider: "elevenlabs" },
      }),
      material: Buffer.from("qqzzvv-eleven"),
      initialAccess: "project",
    });
    const xai = await service.createItem(main, {
      metadata: metadata("Imported environment key", { aliases: ["XAI_API_KEY"] }),
      material: Buffer.from("qqzzvv-xai"),
      initialAccess: "project",
    });
    await service.createItem(main, {
      metadata: metadata("Stripe billing", { description: "brave-adjacent wording only in a description" }),
      material: Buffer.from("qqzzvv-stripe"),
      initialAccess: "project",
    });
    const ids = (page: { items: { id: string }[] }) => new Set(page.items.map((item) => item.id));

    const query = "elevenlabs brave xai grok";
    expect((await service.searchPage(workerContext(), { query })).total).toBe(0);
    const any = await service.searchPage(workerContext(), { query, match: "any" });
    expect(ids(any)).toContain(brave.id);
    expect(ids(any)).toContain(eleven.id);
    expect(ids(any)).toContain(xai.id);

    // An item matching more of the words ranks first.
    const both = await service.searchPage(workerContext(), { query: "brave search", match: "any" });
    expect(both.items[0]?.id).toBe(brave.id);

    // Paging keeps the mode: a cursor from one mode is refused by the other.
    const firstPage = await service.searchPage(workerContext(), { query, match: "any", limit: 1 });
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    const secondPage = await service.searchPage(workerContext(), {
      query,
      match: "any",
      limit: 1,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.items[0]?.id).not.toBe(firstPage.items[0]?.id);
    await expect(
      service.searchPage(workerContext(), { query, match: "all", limit: 1, cursor: firstPage.nextCursor }),
    ).rejects.toThrow("Invalid vault search cursor");

    // A pattern is a glob over names: title, aliases, tags and the provenance's provider.
    expect(ids(await service.searchPage(workerContext(), { pattern: "*ELEVEN*" }))).toEqual(new Set([eleven.id]));
    expect(ids(await service.searchPage(workerContext(), { pattern: "xai_*" }))).toEqual(new Set([xai.id]));
    expect(ids(await service.searchPage(workerContext(), { pattern: "brave" }))).toEqual(new Set([brave.id]));
    expect(ids(await service.searchPage(workerContext(), { pattern: "*brave-adjacent*" })).size).toBe(0);
    // Stored values are never matched, by a pattern or by a query.
    expect((await service.searchPage(workerContext(), { pattern: "*qqzzvv*" })).total).toBe(0);
    expect((await service.searchPage(workerContext(), { query: "qqzzvv", match: "any" })).total).toBe(0);
    // Pattern and query together: the pattern filters, the query ranks.
    expect(ids(await service.searchPage(workerContext(), { pattern: "*key*", query, match: "any" }))).toEqual(
      new Set([brave.id, xai.id]),
    );
    await expect(service.searchPage(workerContext(), { pattern: "*".repeat(201) })).rejects.toThrow(
      "Invalid vault search pattern",
    );
  });

  it("paginates and searches operator metadata without returning material", async () => {
    const main = mainContext();
    await Promise.all([
      store.fingerprintMaterial(Buffer.from("parallel-fingerprint-a")),
      store.fingerprintMaterial(Buffer.from("parallel-fingerprint-b")),
    ]);
    const itemMetadata = [
      metadata("OpenAI primary", { aliases: ["OPENAI_API_KEY"] }),
      metadata("OpenAI backup", { aliases: ["OPENAI_API_KEY_2"] }),
      metadata("Image provider", { kind: "password", tags: ["images"] }),
      metadata("Database signing key", { kind: "private-key" }),
      metadata("Deployment note", { kind: "secure-note" }),
    ];
    const created: VaultStoredItem[] = [];
    for (const [index, nextMetadata] of itemMetadata.entries()) {
      created.push(
        await service.createItem(main, {
          metadata: nextMetadata,
          material: Buffer.from(`material-${index}`),
        }),
      );
    }

    const operator = operatorContext();
    const first = await service.listItemsPage(operator, { limit: 2 });
    const second = await service.listItemsPage(operator, { limit: 2, cursor: first.nextCursor });
    const third = await service.listItemsPage(operator, { limit: 2, cursor: second.nextCursor });
    expect(first.total).toBe(5);
    expect(first.nextCursor).toBeTruthy();
    expect(second.nextCursor).toBeTruthy();
    expect(third.nextCursor).toBeUndefined();
    expect(new Set([...first.items, ...second.items, ...third.items].map((item) => item.id))).toEqual(
      new Set(created.map((item) => item.id)),
    );

    const matching = await service.listItemsPage(operator, { query: "openai api", limit: 10 });
    expect(matching.total).toBe(2);
    expect(matching.items.map((item) => item.metadata.title)).toEqual(
      expect.arrayContaining(["OpenAI primary", "OpenAI backup"]),
    );
    expect(JSON.stringify(matching)).not.toContain("material-");

    const privateKeys = await service.listItemsPage(operator, { kind: "private-key" });
    expect(privateKeys.items).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ title: "Database signing key" }),
      }),
    ]);

    const named = await service.listItemsPage(operator, { ids: [created[3].id, created[0].id, "no-such-item"] });
    expect(named.total).toBe(2);
    expect(new Set(named.items.map((item) => item.id))).toEqual(new Set([created[0].id, created[3].id]));
    expect((await service.listItemsPage(operator, { ids: [] })).items).toEqual([]);
  });

  it("keeps disabled item metadata and grants available to management", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Paused provider key"),
      material: Buffer.from("paused-value"),
    });
    const grant = await service.grantItem(main, {
      itemId: item.id,
      principalType: "project",
      principalId: "project-a",
      actions: ["use"],
    });
    await service.setItemEnabled(main, item.id, false);

    await expect(service.getManagedItem(main, item.id)).resolves.toMatchObject({
      id: item.id,
      status: "disabled",
    });
    await expect(service.listItemGrants(main, item.id)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: grant.id })]),
    );
  });

  it("returns a purpose-bound lease for use without returning the value", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Provider key"),
      material: Buffer.from("never-in-the-tool-result"),
    });
    await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });

    const result = await service.getItem(workerContext(), { itemId: item.id, mode: "use" });
    expect(result).toMatchObject({ mode: "use" });
    expect(JSON.stringify(result)).not.toContain("never-in-the-tool-result");
    if (result.mode !== "use") {
      throw new Error("Expected a vault lease");
    }
    await expect(service.consumeLease(result.lease, workerContext())).resolves.toEqual(
      Buffer.from("never-in-the-tool-result"),
    );
  });

  it("keeps read separate, explicit and marked for sensitive transport", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Readable note", { kind: "secure-note" }),
      material: Buffer.from("model-readable-note"),
    });
    await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    await expect(service.getItem(workerContext(), { itemId: item.id, mode: "read" })).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );

    await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["read"],
    });
    const result = await service.getItem(workerContext(), { itemId: item.id, mode: "read" });
    expect(result).toMatchObject({
      mode: "read",
      sensitive: true,
      persistedPlaceholder: "[vault value redacted]",
    });
    if (result.mode !== "read") {
      throw new Error("Expected a sensitive vault value");
    }
    expect(result.value).toEqual(Buffer.from("model-readable-note"));
  });

  it("rejects read grants for credential kinds", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Use-only provider key"),
      material: Buffer.from("must-never-reach-the-model"),
    });
    await expect(
      service.grantItem(main, {
        itemId: item.id,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["discover", "read"],
      }),
    ).rejects.toThrow("secure-note");

    await expect(service.getItem(workerContext(), { itemId: item.id, mode: "read" })).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(service.checkItemAccess(workerContext(), { itemId: item.id, mode: "read" })).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
  });

  it("opens reusable destination-bound sessions and invalidates them immediately", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Brokered provider key"),
      material: Buffer.from("broker-only-value"),
    });
    const grant = await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    const binding = await service.createUseBinding(main, {
      itemId: item.id,
      projectId: "project-a",
      principalType: "agent",
      principalId: "worker-a",
      consumer: "player-one-use",
      purpose: "read charges",
      policy: httpUsePolicy,
    });
    await expect(
      service.getAvailableUseBinding(
        workerContext({ consumer: "exec", purpose: "select approved binding" }),
        binding.id,
      ),
    ).resolves.toMatchObject({ id: binding.id, consumer: "player-one-use", purpose: "read charges" });
    const context = workerContext({ consumer: "player-one-use", purpose: "read charges" });
    const opened = await service.openUseSession(context, { bindingId: binding.id });
    expect(JSON.stringify(opened)).not.toContain("broker-only-value");

    const first = await service.authorizeUseSession(opened.capability, context);
    expect(first.material).toEqual(Buffer.from("broker-only-value"));
    first.material.fill(0);
    const second = await service.authorizeUseSession(opened.capability, context);
    expect(second.session.id).toBe(opened.session.id);
    second.material.fill(0);
    await expect(service.listUseSessions(operatorContext())).resolves.toEqual([
      expect.objectContaining({ id: opened.session.id, bindingId: binding.id }),
    ]);

    await expect(service.revokeUseSession(operatorContext(), opened.session.id)).resolves.toMatchObject({
      id: opened.session.id,
      bindingId: binding.id,
    });
    await expect(service.listUseSessions(operatorContext())).resolves.toEqual([]);
    await expect(service.authorizeUseSession(opened.capability, context)).rejects.toThrow(/invalid/i);

    const afterOperatorRelease = await service.openUseSession(context, { bindingId: binding.id });
    await service.revokeGrant(main, grant.id);
    await expect(service.authorizeUseSession(afterOperatorRelease.capability, context)).rejects.toThrow(/invalid/i);
  });

  it("pins sessions to policy epoch, binding revision and runtime identity", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Pinned provider key"),
      material: Buffer.from("broker-only-value"),
    });
    await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    const binding = await service.createUseBinding(main, {
      itemId: item.id,
      projectId: "project-a",
      principalType: "agent",
      principalId: "worker-a",
      consumer: "player-one-use",
      purpose: "read charges",
      policy: httpUsePolicy,
    });
    const context = workerContext({ consumer: "player-one-use", purpose: "read charges" });
    const opened = await service.openUseSession(context, { bindingId: binding.id });

    await expect(
      service.authorizeUseSession(opened.capability, {
        ...context,
        runtimeIdentity: "uid:22002",
      }),
    ).rejects.toThrow(/binding/i);

    await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-b",
      actions: ["discover"],
    });
    await expect(service.authorizeUseSession(opened.capability, context)).rejects.toThrow(/invalid/i);
  });

  it("auto-binds an exact use policy when durable use is already granted", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Granted provider key"),
      material: Buffer.from("granted-secret"),
    });
    await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    const context = workerContext({ consumer: "player-one-use", purpose: "read charges" });
    const first = await service.requestUse(context, {
      itemId: item.id,
      policy: httpUsePolicy,
    });
    if (first.status !== "already-granted") {
      throw new Error("Expected an automatic binding");
    }
    const duplicate = await service.requestUse(context, {
      itemId: item.id,
      policy: httpUsePolicy,
    });
    expect(duplicate).toMatchObject({
      status: "already-granted",
      binding: { id: first.binding.id },
    });
    expect(JSON.stringify(first)).not.toContain("granted-secret");
    await expect(service.listAvailableUseBindings(context, item.id)).resolves.toEqual([
      expect.objectContaining({ id: first.binding.id }),
    ]);
  });

  it("lets an agent-created item bind immediately in its current project", async () => {
    const creator = workerContext();
    const item = await service.createItem(creator, {
      metadata: metadata("Creator provider key"),
      material: Buffer.from("creator-secret"),
    });

    await expect(
      service.requestUse(creator, {
        itemId: item.id,
        policy: httpUsePolicy,
      }),
    ).resolves.toMatchObject({
      status: "already-granted",
      binding: {
        itemId: item.id,
        principalType: "agent",
        principalId: "worker-a",
        projectId: "project-a",
      },
    });
  });

  it("does not create a second use-specific approval when durable use is absent", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Discover-only provider key"),
      material: Buffer.from("discover-only-secret"),
    });
    await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover"],
    });

    await expect(
      service.requestUse(workerContext(), {
        itemId: item.id,
        policy: httpUsePolicy,
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    expect(store.listUseRequests({ itemId: item.id, status: "pending" })).toEqual([]);
  });

  it("routes cross-boundary durable access through operator approval", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Approval-only provider key"),
      material: Buffer.from("approval-secret"),
    });
    const context = workerContext();
    const requested = await service.requestAccess(context, {
      itemId: item.id,
      actions: ["discover", "use"],
      reason: "Needed for billing",
    });
    if (requested.status !== "pending") {
      throw new Error("Expected a durable access request");
    }
    // The operator's list names the item, so a row on the Requests page says
    // what it is for without opening it (#753 C).
    await expect(service.listAccessRequests(operatorContext(), { status: "pending" })).resolves.toEqual([
      expect.objectContaining({ id: requested.request.id, itemTitle: "Approval-only provider key" }),
    ]);
    const approved = await service.decideAccessRequest(operatorContext(), requested.request.id, {
      decision: "approve",
      reason: "Approved in the Vault UI",
    });
    expect(approved).toMatchObject({ status: "approved", grantId: expect.any(String) });
    expect(store.getGrant(approved.grantId!)).toMatchObject({
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
    });
    await expect(service.checkItemAccess(context, { itemId: item.id, mode: "use" })).resolves.toMatchObject({
      allowed: true,
    });
    await expect(service.listAccessEvents(operatorContext(), { itemId: item.id })).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "request-created" }),
        expect.objectContaining({ type: "request-approved" }),
        expect.objectContaining({ type: "grant-created" }),
      ]),
    );
  });

  it("rejects divergent or unscoped access-request targets before they can grant authority", async () => {
    const item = await service.createItem(mainContext(), {
      metadata: metadata("Scoped approval provider key"),
      material: Buffer.from("scoped-approval-secret"),
    });

    await expect(
      service.requestAccess(mainContext(), {
        itemId: item.id,
        target: {
          principalType: "project",
          principalId: "project-b",
          projectId: "project-a",
        },
        actions: ["discover", "use"],
      }),
    ).rejects.toThrow("vault_access_request_project_mismatch");
    expect(store.listAccessRequests({ itemId: item.id })).toEqual([]);

    const unscoped = store.addAccessRequest({
      itemId: item.id,
      requester: { principalType: "agent", principalId: "worker-a", projectId: "project-a" },
      target: { principalType: "agent", principalId: "worker-a" },
      actions: ["discover", "use"],
      expiresAt: Date.now() + 60_000,
    });
    await expect(service.decideAccessRequest(operatorContext(), unscoped.id, { decision: "approve" })).rejects.toThrow(
      "vault_access_request_project_required",
    );
    expect(
      store.listGrants(item.id).filter((grant) => grant.principalId === "worker-a" && grant.principalType === "agent"),
    ).toEqual([]);
    await expect(
      service.decideAccessRequest(operatorContext(), unscoped.id, { decision: "deny" }),
    ).resolves.toMatchObject({ status: "denied", grantId: undefined });

    const divergent = store.addAccessRequest({
      itemId: item.id,
      requester: { principalType: "agent", principalId: "worker-a", projectId: "project-a" },
      target: {
        principalType: "project",
        principalId: "project-b",
        projectId: "project-a",
      },
      actions: ["discover", "use"],
      expiresAt: Date.now() + 60_000,
    });
    await expect(service.decideAccessRequest(operatorContext(), divergent.id, { decision: "approve" })).rejects.toThrow(
      "vault_access_request_project_mismatch",
    );
    expect(
      store
        .listGrants(item.id)
        .filter((grant) => grant.principalType === "project" && grant.principalId === "project-b"),
    ).toEqual([]);
  });

  // #316: an item that expired mid-session vanished from search and was refused by
  // exec, while `access_request` kept answering `already-granted` off the surviving
  // grant rows. The agent re-requested six times over 47 minutes because the only
  // surface it could ask was the one that never checked expiry.
  it("stops reporting already-granted once the item behind the grant has expired", async () => {
    const main = mainContext();
    const worker = workerContext();
    const expiresAt = Date.now() + 60_000;
    const item = await service.createItem(main, {
      metadata: metadata("Hosting control panel password"),
      material: Buffer.from("expiring-hosting-secret"),
      expiresAt,
    });
    await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });

    // While the item is live, all three surfaces agree the worker may use it.
    await expect(service.checkItemAccess(worker, { itemId: item.id, mode: "use" })).resolves.toMatchObject({
      allowed: true,
    });
    await expect(
      service.requestAccess(worker, { itemId: item.id, actions: ["discover", "use"] }),
    ).resolves.toMatchObject({ status: "already-granted" });
    expect((await service.search(worker, {})).map((entry) => entry.id)).toContain(item.id);

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(expiresAt + 1_000);

      // Search hides the expired item and exec refuses to use it ...
      expect((await service.search(worker, {})).map((entry) => entry.id)).not.toContain(item.id);
      await expect(service.checkItemAccess(worker, { itemId: item.id, mode: "use" })).rejects.toBeInstanceOf(
        VaultAccessDeniedError,
      );

      // ... so the access request must not answer with a grant it cannot honour.
      await expect(
        service.requestAccess(worker, { itemId: item.id, actions: ["discover", "use"] }),
      ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    } finally {
      vi.useRealTimers();
    }
  });

  // The expiry check above arrived by routing `requestAccess` through `#itemOrDeny`,
  // which also owns the older "item is gone" rule. Nothing pinned that half, so a
  // later edit to the shared gate could drop it silently.
  it("refuses an access request for an item that no longer exists", async () => {
    const main = mainContext();
    const worker = workerContext();
    const item = await service.createItem(main, {
      metadata: metadata("Retired deployment key"),
      material: Buffer.from("retired-secret"),
    });
    await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    await expect(
      service.requestAccess(worker, { itemId: item.id, actions: ["discover", "use"] }),
    ).resolves.toMatchObject({ status: "already-granted" });

    await service.deleteItem(main, item.id, { force: true });

    await expect(
      service.requestAccess(worker, { itemId: item.id, actions: ["discover", "use"] }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
  });

  it("lets owners propose cross-project sharing while non-owners remain self-scoped", async () => {
    const owner = workerContext();
    const item = await service.createItem(owner, {
      metadata: metadata("Owner-shared provider key"),
      material: Buffer.from("owner-shared-secret"),
    });
    const crossProjectTarget = {
      principalType: "project" as const,
      principalId: "project-b",
      projectId: "project-b",
    };
    await expect(
      service.requestAccess(
        workerContext({
          principalId: "worker-b",
          agentId: "worker-b",
          sessionKey: "worker-b-session",
        }),
        {
          itemId: item.id,
          target: crossProjectTarget,
          actions: ["discover", "use"],
        },
      ),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    const requested = await service.requestAccess(owner, {
      itemId: item.id,
      target: crossProjectTarget,
      actions: ["discover", "use"],
      reason: "Share with the customer project",
    });
    if (requested.status !== "pending") {
      throw new Error("Expected operator review");
    }
    await service.decideAccessRequest(operatorContext(), requested.request.id, {
      decision: "approve",
    });
    await expect(
      service.checkItemAccess(
        workerContext({
          principalId: "worker-c",
          agentId: "worker-c",
          projectId: "project-b",
          sessionKey: "worker-c-session",
        }),
        { itemId: item.id, mode: "use" },
      ),
    ).resolves.toMatchObject({ allowed: true });
  });

  it("records denied access requests without creating authority", async () => {
    const item = await service.createItem(mainContext(), {
      metadata: metadata("Denied provider key"),
      material: Buffer.from("denied-secret"),
    });
    const context = workerContext();
    const requested = await service.requestAccess(context, {
      itemId: item.id,
      actions: ["discover", "use"],
      reason: "Delete account",
    });
    if (requested.status !== "pending") {
      throw new Error("Expected a pending request");
    }
    await expect(
      service.decideAccessRequest(operatorContext(), requested.request.id, {
        decision: "deny",
        reason: "Outside the approved task",
      }),
    ).resolves.toMatchObject({ status: "denied", grantId: undefined });
    await expect(service.checkItemAccess(context, { itemId: item.id, mode: "use" })).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
  });

  it("invalidates leases on rotation and revocation", async () => {
    const main = mainContext();
    const item = await service.createItem(main, {
      metadata: metadata("Rotating key"),
      material: Buffer.from("version-one"),
    });
    const grant = await service.grantItem(main, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    const beforeRotation = await service.getItem(workerContext(), {
      itemId: item.id,
      mode: "use",
    });
    if (beforeRotation.mode !== "use") {
      throw new Error("Expected lease");
    }

    await service.replaceItem(main, item.id, {
      metadata: item.metadata,
      material: Buffer.from("version-two"),
    });
    await expect(service.consumeLease(beforeRotation.lease, workerContext())).rejects.toThrow(/invalid/i);

    const beforeRevoke = await service.getItem(workerContext(), { itemId: item.id, mode: "use" });
    if (beforeRevoke.mode !== "use") {
      throw new Error("Expected lease");
    }
    await service.revokeGrant(main, grant.id);
    await expect(service.consumeLease(beforeRevoke.lease, workerContext())).rejects.toThrow(/invalid/i);
  });

  it("defends the service boundary against sandbox and passthrough callers", async () => {
    await expect(service.search(workerContext({ sandboxed: true }), {})).rejects.toBeInstanceOf(VaultAccessDeniedError);
    await expect(service.search(workerContext({ passthrough: true }), {})).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
  });

  it("resolves integration-bound material only inside the named server-side consumer", async () => {
    const item = await service.createItem(mainContext(), {
      metadata: metadata("Image provider key"),
      material: Buffer.from("server-side-image-key"),
    });
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "integration",
      principalId: "image:openai",
      actions: ["use"],
    });
    const integrationContext = workerContext({
      principalType: "integration",
      principalId: "image:openai",
      agentId: undefined,
      consumer: "image:openai",
      purpose: "image generation",
      sandboxed: true,
    });

    await expect(service.resolveForIntegration(integrationContext, item.id)).resolves.toEqual(
      Buffer.from("server-side-image-key"),
    );
    await expect(
      service.resolveForIntegration(
        { ...integrationContext, principalId: "image:xai", consumer: "image:xai" },
        item.id,
      ),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
  });

  it("resolves imported bindings by source ID without granting metadata discovery", async () => {
    const item = await service.createItem(mainContext(), {
      metadata: metadata("Anthropic usage session", {
        provenance: {
          sourceType: "process-env",
          sourceId: "process-env:CLAUDE_AI_SESSION_KEY",
        },
      }),
      material: Buffer.from("sk-ant-vault-session"),
    });
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "integration",
      principalId: "provider-usage:anthropic",
      actions: ["use"],
    });
    const context = workerContext({
      principalType: "integration",
      principalId: "provider-usage:anthropic",
      agentId: undefined,
      consumer: "provider-usage:anthropic",
      purpose: "provider usage reporting",
    });

    await expect(service.resolveImportedForIntegration(context, "process-env:CLAUDE_AI_SESSION_KEY")).resolves.toEqual(
      Buffer.from("sk-ant-vault-session"),
    );
    await expect(
      service.resolveImportedForIntegration(
        { ...context, principalId: "provider:anthropic", consumer: "provider:anthropic" },
        "process-env:CLAUDE_AI_SESSION_KEY",
      ),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
  });

  it("stores redacted audit facts without values or human metadata", async () => {
    const item = await service.createItem(mainContext(), {
      metadata: metadata("Audit-sensitive title"),
      material: Buffer.from("audit-sensitive-value"),
    });
    await service.search(mainContext(), { query: "Audit-sensitive title" });

    const audit = store.listAudit(100);
    expect(audit.some((entry) => entry.itemId === item.id && entry.action === "create")).toBe(true);
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain("Audit-sensitive title");
    expect(serialized).not.toContain("audit-sensitive-value");
  });

  it("lets a grant's own recipient revoke its allow grant on an operator-managed cross-project item and logs it", async () => {
    const operator = operatorContext("project-ops");
    const item = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: metadata("Ops SSH key", { kind: "private-key" }),
      material: Buffer.from("ssh-private-key-material"),
    });
    const recipient = workerContext({
      principalId: "local-ops",
      agentId: "local-ops",
      projectId: "project-local",
      consumer: "oc_vault",
      purpose: "revoke own grant",
    });
    const requested = await service.requestAccess(recipient, {
      itemId: item.id,
      actions: ["discover", "use"],
      reason: "temporary ops access",
    });
    if (requested.status !== "pending") {
      throw new Error("Expected pending access request");
    }
    const approved = await service.decideAccessRequest(operator, requested.request.id, {
      decision: "approve",
    });
    expect(approved.grantId).toBeTruthy();
    const grantId = approved.grantId!;

    await expect(service.checkItemAccess(recipient, { itemId: item.id, mode: "use" })).resolves.toMatchObject({
      allowed: true,
    });

    await service.revokeGrant(recipient, grantId);

    expect(store.getGrant(grantId)).toBeUndefined();
    await expect(service.checkItemAccess(recipient, { itemId: item.id, mode: "use" })).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    expect(store.listAccessEvents({ itemId: item.id })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "grant-revoked",
          grantId,
          effect: "allow",
          actor: { principalType: "agent", principalId: "local-ops", projectId: "project-local" },
          target: { principalType: "agent", principalId: "local-ops", projectId: "project-local" },
        }),
      ]),
    );
    expect(store.listAudit(100)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          itemId: item.id,
          action: "revoke",
          outcome: "allowed",
          principalType: "agent",
          principalId: "local-ops",
        }),
      ]),
    );

    // Recipient may also revoke its own global (all-project) allow grant.
    const globalGrant = await service.grantItem(operator, {
      itemId: item.id,
      principalType: "agent",
      principalId: "local-ops",
      projectId: null,
      actions: ["discover", "use"],
    });
    await service.revokeGrant(recipient, globalGrant.id);
    expect(store.getGrant(globalGrant.id)).toBeUndefined();
  });

  it("lets the requesting agent revoke an approved allow grant it requested for another recipient and logs it", async () => {
    const operator = operatorContext("project-ops");
    const item = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: metadata("Delegated key"),
      material: Buffer.from("delegated-secret"),
    });
    const requester = mainContext();
    const requested = await service.requestAccess(requester, {
      itemId: item.id,
      target: { principalType: "agent", principalId: "worker-b", projectId: "project-b" },
      actions: ["discover", "use"],
      reason: "delegate work",
    });
    if (requested.status !== "pending") {
      throw new Error("Expected pending access request");
    }
    const approved = await service.decideAccessRequest(operator, requested.request.id, {
      decision: "approve",
    });
    const grantId = approved.grantId!;

    await service.revokeGrant(requester, grantId);

    expect(store.getGrant(grantId)).toBeUndefined();
    expect(store.listAccessEvents({ itemId: item.id })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "grant-revoked",
          grantId,
          effect: "allow",
          actor: { principalType: "agent", principalId: "main", projectId: "project-a" },
          target: { principalType: "agent", principalId: "worker-b", projectId: "project-b" },
        }),
      ]),
    );
    expect(store.listAudit(100)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          itemId: item.id,
          action: "revoke",
          outcome: "allowed",
          principalType: "agent",
          principalId: "main",
        }),
      ]),
    );
  });

  it("refuses grant revocation by a different agent, from another project, or when it would widen access", async () => {
    const operator = operatorContext("project-ops");
    const item = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: metadata("Guarded key"),
      material: Buffer.from("guarded-secret"),
    });
    const recipient = workerContext({
      principalId: "local-ops",
      agentId: "local-ops",
      projectId: "project-local",
    });
    const otherAgent = workerContext({
      principalId: "worker-other",
      agentId: "worker-other",
      projectId: "project-local",
    });
    const recipientOtherProject = workerContext({
      principalId: "local-ops",
      agentId: "local-ops",
      projectId: "project-other",
    });

    const requested = await service.requestAccess(recipient, {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    if (requested.status !== "pending") {
      throw new Error("Expected pending access request");
    }
    const approved = await service.decideAccessRequest(operator, requested.request.id, {
      decision: "approve",
    });
    const allowGrantId = approved.grantId!;

    // Another agent cannot revoke local-ops's grant.
    await expect(service.revokeGrant(otherAgent, allowGrantId)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    // Same agent in a different project cannot revoke the grant either.
    await expect(service.revokeGrant(recipientOtherProject, allowGrantId)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    // Sandboxed and passthrough callers cannot self-revoke.
    await expect(service.revokeGrant({ ...recipient, sandboxed: true }, allowGrantId)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    await expect(service.revokeGrant({ ...recipient, passthrough: true }, allowGrantId)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    expect(store.getGrant(allowGrantId)).toBeDefined();

    // A deny grant widens access if removed, so neither recipient nor requester can self-revoke it.
    const denyRequest = await service.requestAccess(mainContext(), {
      itemId: item.id,
      target: { principalType: "agent", principalId: "local-ops", projectId: "project-local" },
      effect: "deny",
      actions: ["discover", "use"],
    });
    if (denyRequest.status !== "pending") {
      throw new Error("Expected pending deny access request");
    }
    const approvedDeny = await service.decideAccessRequest(operator, denyRequest.request.id, {
      decision: "approve",
    });
    const denyGrantId = approvedDeny.grantId!;
    await expect(service.revokeGrant(recipient, denyGrantId)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    await expect(service.revokeGrant(mainContext(), denyGrantId)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    expect(store.getGrant(denyGrantId)).toBeDefined();

    // A requesting agent in a different project cannot revoke a grant it requested in project-a.
    const delegatedRequest = await service.requestAccess(mainContext(), {
      itemId: item.id,
      target: { principalType: "agent", principalId: "worker-b", projectId: "project-b" },
      actions: ["discover", "use"],
    });
    if (delegatedRequest.status !== "pending") {
      throw new Error("Expected pending delegated access request");
    }
    const approvedDelegated = await service.decideAccessRequest(operator, delegatedRequest.request.id, {
      decision: "approve",
    });
    const delegatedGrantId = approvedDelegated.grantId!;
    await expect(
      service.revokeGrant({ ...mainContext(), projectId: "project-other" }, delegatedGrantId),
    ).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    expect(store.getGrant(delegatedGrantId)).toBeDefined();

    // Broad project or trusted-agents grants cannot be revoked by a member that did not request them.
    const projectGrant = await service.grantItem(operator, {
      itemId: item.id,
      principalType: "project",
      principalId: "project-local",
      projectId: "project-local",
      actions: ["discover", "use"],
    });
    const trustedGrant = await service.grantItem(operator, {
      itemId: item.id,
      principalType: "trusted-agents",
      projectId: null,
      actions: ["discover", "use"],
    });
    await expect(service.revokeGrant(recipient, projectGrant.id)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    await expect(service.revokeGrant(recipient, trustedGrant.id)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    expect(store.getGrant(projectGrant.id)).toBeDefined();
    expect(store.getGrant(trustedGrant.id)).toBeDefined();

    // A harness principal cannot self-revoke its own harness grant.
    const harnessGrant = await service.grantItem(operator, {
      itemId: item.id,
      principalType: "harness",
      principalId: "claude",
      projectId: "project-local",
      actions: ["discover", "use"],
    });
    await expect(
      service.revokeGrant(
        {
          principalType: "harness",
          principalId: "claude",
          projectId: "project-local",
          consumer: "oc_vault",
          purpose: "revoke harness grant",
        },
        harnessGrant.id,
      ),
    ).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    expect(store.getGrant(harnessGrant.id)).toBeDefined();
  });

  it("refuses requester self-revoke on approved project or trusted-agents grants so sibling agents keep access", async () => {
    const operator = operatorContext("project-ops");
    const projectItem = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: metadata("Shared project key"),
      material: Buffer.from("shared-project-secret"),
    });
    const requester = workerContext({
      principalId: "local-ops",
      agentId: "local-ops",
      projectId: "project-local",
    });
    const sibling = workerContext({
      principalId: "worker-other",
      agentId: "worker-other",
      projectId: "project-local",
    });

    const projectReq = await service.requestAccess(requester, {
      itemId: projectItem.id,
      target: { principalType: "project", principalId: "project-local", projectId: "project-local" },
      actions: ["discover", "use"],
      reason: "project-wide access",
    });
    if (projectReq.status !== "pending") {
      throw new Error("Expected pending project access request");
    }
    const approvedProject = await service.decideAccessRequest(operator, projectReq.request.id, {
      decision: "approve",
    });
    const projectGrantId = approvedProject.grantId!;

    await expect(service.revokeGrant(requester, projectGrantId)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    expect(store.getGrant(projectGrantId)).toBeDefined();
    await expect(service.checkItemAccess(sibling, { itemId: projectItem.id, mode: "use" })).resolves.toMatchObject({
      allowed: true,
    });

    // Same for a trusted-agents grant requested by main: revoking it would strip every other agent.
    const trustedItem = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: metadata("Trusted agents key"),
      material: Buffer.from("trusted-agents-secret"),
    });
    const main = mainContext();
    const trustedReq = await service.requestAccess(main, {
      itemId: trustedItem.id,
      target: { principalType: "trusted-agents", projectId: "project-local" },
      actions: ["discover", "use"],
      reason: "all trusted agents in project-local",
    });
    if (trustedReq.status !== "pending") {
      throw new Error("Expected pending trusted-agents access request");
    }
    const approvedTrusted = await service.decideAccessRequest(operator, trustedReq.request.id, {
      decision: "approve",
    });
    const trustedGrantId = approvedTrusted.grantId!;

    await expect(service.revokeGrant(main, trustedGrantId)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    expect(store.getGrant(trustedGrantId)).toBeDefined();
    await expect(service.checkItemAccess(sibling, { itemId: trustedItem.id, mode: "use" })).resolves.toMatchObject({
      allowed: true,
    });
  });

  it("filters listOwnAccessRequests by itemId, follows merged item redirects, and preserves the status-string overload", async () => {
    const operator = operatorContext();
    const worker = workerContext();
    const itemA = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: metadata("First requested key"),
      material: Buffer.from("shared-secret-material"),
    });
    const itemB = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: metadata("Second requested key"),
      material: Buffer.from("other-secret-material"),
    });
    const itemADuplicate = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: metadata("Duplicate first key"),
      material: Buffer.from("shared-secret-material"),
    });

    await service.requestAccess(worker, { itemId: itemA.id, actions: ["discover", "use"], reason: "first" });
    await service.requestAccess(worker, { itemId: itemB.id, actions: ["discover", "use"], reason: "second" });

    const onlyA = await service.listOwnAccessRequests(worker, { itemId: itemA.id });
    expect(onlyA.map((entry) => entry.itemId)).toEqual([itemA.id]);

    const missing = await service.listOwnAccessRequests(worker, { itemId: "non-existent-item" });
    expect(missing).toEqual([]);

    const allPending = await service.listOwnAccessRequests(worker, "pending");
    expect(allPending.map((entry) => entry.itemId).toSorted()).toEqual([itemA.id, itemB.id].toSorted());

    // After a duplicate merge, querying by the retired item id still finds the survivor's request.
    expect(store.mergeItemInto(itemADuplicate.id, itemA.id)).toBe(true);
    const viaRedirect = await service.listOwnAccessRequests(worker, { itemId: itemADuplicate.id });
    expect(viaRedirect.map((entry) => entry.itemId)).toEqual([itemA.id]);
  });
});
