import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Whether a harness acts for the operator is read from its key at the moment
 * it matters, never from what it queued: a live key with `mcp.owner` does, a
 * revoked or expired one does not (planning/easy-mcp/README.md, "Owner
 * switch").
 *
 * The id lookup runs against the real store. The scope cases hand the helper a
 * record through the same function, because the store's scope vocabulary
 * learns the `mcp.*` scopes in lane 1 of the same build.
 */

const stored = vi.hoisted(() => ({
  override: undefined as undefined | ((id: string) => { id: string; scopes: string[] } | null),
  asked: [] as string[],
}));

vi.mock("./api-keys-store.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api-keys-store.js")>();
  return {
    ...original,
    resolveLiveApiKeyById: (id: string, nowMs?: number) => {
      stored.asked.push(id);
      return stored.override ? stored.override(id) : original.resolveLiveApiKeyById(id, nowMs);
    },
  };
});

const { closeEasyDb, setEasyDbPathForTests } = await import("../easy-db/database.js");
const { createApiKey, resolveLiveApiKeyById, revokeApiKey } = await import("./api-keys-store.js");
const { isMcpOwnerDelegationLive } = await import("./mcp-owner-delegation.js");

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mcp-owner-delegation-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  stored.override = undefined;
  stored.asked = [];
});

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("resolveLiveApiKeyById", () => {
  it("answers a live key, and nothing for a revoked, expired or unknown one", () => {
    const now = Date.now();
    const live = createApiKey({ name: "live", scopes: ["completions"] }).record;
    const expiring = createApiKey({ name: "expiring", scopes: ["completions"], expiresAt: now + 60_000 }).record;
    const revoked = createApiKey({ name: "revoked", scopes: ["completions"] }).record;
    revokeApiKey(revoked.id);

    expect(resolveLiveApiKeyById(live.id)).toMatchObject({ id: live.id, revokedAt: null });
    expect(resolveLiveApiKeyById(expiring.id, now)).toMatchObject({ id: expiring.id });
    expect(resolveLiveApiKeyById(expiring.id, now + 60_000)).toBeNull();
    expect(resolveLiveApiKeyById(revoked.id)).toBeNull();
    expect(resolveLiveApiKeyById("ak_nobody")).toBeNull();
  });
});

describe("isMcpOwnerDelegationLive", () => {
  it("is true for a live key with the owner switch, and false without it", () => {
    stored.override = (id) => ({ id, scopes: ["mcp.chat", "mcp.owner"] });
    expect(isMcpOwnerDelegationLive("mcp:ak_laptop")).toBe(true);
    expect(stored.asked).toEqual(["ak_laptop"]);

    stored.override = (id) => ({ id, scopes: ["mcp.chat"] });
    expect(isMcpOwnerDelegationLive("mcp:ak_laptop")).toBe(false);
  });

  it("is false for a revoked key, read from the real store", () => {
    const key = createApiKey({ name: "laptop", scopes: ["completions"] }).record;
    revokeApiKey(key.id);
    expect(isMcpOwnerDelegationLive(`mcp:${key.id}`)).toBe(false);
  });

  it("never asks the store about a peer outside the harness namespace", () => {
    stored.override = (id) => ({ id, scopes: ["mcp.owner"] });
    for (const peerId of ["peer-1", "@open", "mcp:", undefined]) {
      expect(isMcpOwnerDelegationLive(peerId)).toBe(false);
    }
    expect(stored.asked).toEqual([]);
  });
});
