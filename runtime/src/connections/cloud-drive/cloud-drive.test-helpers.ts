import { vi } from "vitest";
import type { ConnectionOAuthIntent } from "../types.js";

/** An in-memory intent store with the claim and finish semantics the adapters rely on. */
export function intentStore() {
  const intents = new Map<string, ConnectionOAuthIntent>();
  return {
    intents,
    prune: vi.fn(),
    create: vi.fn((intent: ConnectionOAuthIntent) => intents.set(intent.id, intent)),
    get: vi.fn((_adapter: string, id: string) => intents.get(id)),
    getById: vi.fn((id: string) => intents.get(id)),
    updateCredentialItemId: vi.fn((intent: ConnectionOAuthIntent, credentialItemId: string, now: number) => {
      const updated = { ...intent, credentialItemId, updatedAt: now };
      intents.set(intent.id, updated);
      return updated;
    }),
    claim: vi.fn((_adapter: string, id: string, now: number, leaseMs: number) => {
      const intent = intents.get(id);
      if (!intent || (intent.status !== "pending" && intent.status !== "processing")) {
        return undefined;
      }
      const processing = { ...intent, status: "processing" as const, processingUntil: now + leaseMs, updatedAt: now };
      intents.set(id, processing);
      return processing;
    }),
    finish: vi.fn(
      (
        intent: ConnectionOAuthIntent,
        input: { status: "complete" | "failed" | "expired"; now: number; accountHint?: string; errorCode?: string },
      ) => {
        const finished = {
          ...intent,
          status: input.status,
          accountHint: input.accountHint,
          errorCode: input.errorCode,
          updatedAt: input.now,
          completedAt: input.now,
        };
        intents.set(intent.id, finished);
        return finished;
      },
    ),
  };
}

export function capturedSecretItem(adapter: string, id = `${adapter}-client-1`) {
  return {
    id,
    projectId: "project-1",
    accessMode: "owner-managed",
    creator: { principalType: "operator" },
    status: "active",
    currentVersion: 1,
    materialFingerprint: "fixture",
    policyEpoch: 1,
    createdAt: 1,
    updatedAt: 1,
    metadata: {
      kind: "credential-bundle",
      exposure: "secure-only",
      title: `${adapter} app client secret`,
      tags: [adapter, "oauth-client", "cloud-drive", "user-prompt", "user-supplied"],
      aliases: [],
      provenance: { sourceType: "user-prompt", sourceId: "prompt-1" },
    },
  } as any;
}

/** An in-memory Vault holding items, faithful to the calls the adapters make. */
export function memoryVault(initial: Array<{ item: any; material: Buffer }>) {
  const items = new Map(
    initial.map((entry) => [entry.item.id, { item: entry.item, material: Buffer.from(entry.material) }]),
  );
  const grants: Array<Record<string, unknown>> = [];
  const view = (item: any) => ({
    id: item.id,
    projectId: item.projectId,
    status: item.status,
    kind: item.metadata.kind,
    tags: item.metadata.tags,
    provenance: item.metadata.provenance,
    currentVersion: item.currentVersion,
  });
  const entry = (id: string) => {
    const found = items.get(id);
    if (!found) {
      throw new Error("not found");
    }
    return found;
  };
  const service = {
    search: vi.fn(async (_context: unknown, input: { kind?: string; tags?: string[] }) =>
      [...items.values()]
        .map((candidate) => candidate.item)
        .filter(
          (item) =>
            (!input.kind || item.metadata.kind === input.kind) &&
            (input.tags ?? []).every((tag) => item.metadata.tags.includes(tag)),
        )
        .map(view),
    ),
    checkItemAccess: vi.fn(async (_context: unknown, input: { itemId: string }) => ({
      allowed: true,
      item: view(entry(input.itemId).item),
    })),
    getManagedItem: vi.fn(async (_context: unknown, id: string) => entry(id).item),
    grantItem: vi.fn(async (_context: unknown, input: Record<string, unknown>) => {
      const grant = { id: `grant-${grants.length + 1}`, effect: "allow", ...input };
      grants.push(grant);
      return grant;
    }),
    revokeGrant: vi.fn(async (_context: unknown, grantId: string) => {
      const grant = grants.find((candidate) => candidate.id === grantId);
      if (grant) {
        grant.revokedAt = Date.now();
      }
    }),
    listItemGrants: vi.fn(async (_context: unknown, itemId: string) =>
      grants.filter((grant) => grant.itemId === itemId && grant.revokedAt === undefined),
    ),
    resolveForIntegration: vi.fn(async (_context: unknown, id: string) => Buffer.from(entry(id).material)),
    replaceItem: vi.fn(async (_context: unknown, id: string, input: { metadata: any; material: Buffer }) => {
      const found = entry(id);
      found.material.fill(0);
      found.material = Buffer.from(input.material);
      found.item = { ...found.item, currentVersion: found.item.currentVersion + 1, metadata: input.metadata };
      return found.item;
    }),
  };
  return {
    service,
    grants,
    item: (id: string) => entry(id).item,
    material: (id: string) => entry(id).material,
  };
}

export function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

export function bodyText(init?: RequestInit): string {
  return typeof init?.body === "string" ? init.body : "";
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export const CALLER = { agentId: "main", projectId: "project-1", sessionKey: "agent:main:test-chat" };
