import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { MCP_HARNESS_CHANNEL } from "../sessions/remote-author.js";
import { createApiKey, MCP_KEY_CONTACT_CHANNEL, resolveLiveApiKeyById, revokeApiKey } from "./api-keys-store.js";
import { isMcpOwnerDelegationLive } from "./mcp-owner-delegation.js";

/**
 * Whether a harness acts for the operator is read from its key at the moment
 * it matters, never from what it queued: a live key with `mcp.owner` does, a
 * revoked or expired one does not (private-repo/1p/plans/easy-mcp/PLAN.md, "Owner
 * switch"). Against the real key store.
 */

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mcp-owner-delegation-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function harnessKey(scopes: Array<"mcp.chat" | "mcp.owner">, expiresAt?: number) {
  return createApiKey({ name: "Claude Code (laptop)", scopes, contactId: "contact_laptop", expiresAt }).record;
}

describe("the harness's one channel name", () => {
  it("is the same word for the key's contact and for the harness's turns and peer ids", () => {
    // Both are the one `mcp` channel id now (`canon/channel-ids.ts`); this
    // stays so a store that spells it out again cannot drift in silence.
    expect(MCP_KEY_CONTACT_CHANNEL).toBe(MCP_HARNESS_CHANNEL);
  });
});

describe("resolveLiveApiKeyById", () => {
  it("answers a live key with its scopes and contact, and nothing for a revoked, expired or unknown one", () => {
    const now = Date.now();
    const live = harnessKey(["mcp.chat", "mcp.owner"]);
    const expiring = harnessKey(["mcp.chat"], now + 60_000);
    const revoked = createApiKey({ name: "revoked", scopes: ["completions"] }).record;
    revokeApiKey(revoked.id);

    expect(resolveLiveApiKeyById(live.id)).toMatchObject({
      id: live.id,
      scopes: ["mcp.chat", "mcp.owner"],
      contactId: "contact_laptop",
      revokedAt: null,
    });
    expect(resolveLiveApiKeyById(expiring.id, now)).toMatchObject({ id: expiring.id });
    expect(resolveLiveApiKeyById(expiring.id, now + 60_000)).toBeNull();
    expect(resolveLiveApiKeyById(revoked.id)).toBeNull();
    expect(resolveLiveApiKeyById("ak_nobody")).toBeNull();
  });
});

describe("isMcpOwnerDelegationLive", () => {
  it("is true for a live key with the owner switch, and false without it", () => {
    const owner = harnessKey(["mcp.chat", "mcp.owner"]);
    const chatOnly = harnessKey(["mcp.chat"]);

    expect(isMcpOwnerDelegationLive(`mcp:${owner.id}`)).toBe(true);
    expect(isMcpOwnerDelegationLive(`mcp:${chatOnly.id}`)).toBe(false);
  });

  it("is false once the key is revoked or expired, for whatever the harness had queued", () => {
    const revoked = harnessKey(["mcp.chat", "mcp.owner"]);
    revokeApiKey(revoked.id);
    const expired = harnessKey(["mcp.chat", "mcp.owner"], Date.now() - 1_000);

    expect(isMcpOwnerDelegationLive(`mcp:${revoked.id}`)).toBe(false);
    expect(isMcpOwnerDelegationLive(`mcp:${expired.id}`)).toBe(false);
  });

  it("never names a key for a peer outside the harness namespace", () => {
    const owner = harnessKey(["mcp.chat", "mcp.owner"]);
    for (const peerId of [owner.id, `peer:${owner.id}`, "@open", "mcp:", undefined]) {
      expect(isMcpOwnerDelegationLive(peerId)).toBe(false);
    }
  });
});
