import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findChannelContactRef, getContact, OPERATOR_VERIFIER } from "../../flowdown/runtime/contacts.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import {
  API_KEY_TOKEN_PREFIX,
  createApiKey,
  MCP_KEY_CONTACT_CHANNEL,
  resolveApiKeyByToken,
} from "../api-keys-store.js";
import { PROTOCOL_PROXY_ENDPOINTS } from "../protocol-proxy-endpoints.js";
import { ErrorCodes } from "../protocol/index.js";
import { apiKeysHandlers } from "./api-keys.js";

vi.mock("../protocol-proxy-inference.js", () => ({
  // Two rows on two wires: an endpoint's model count depends on which wire
  // it speaks, so a fixture of one family could not tell the counts apart.
  listProtocolProxyModels: vi.fn(async () => [
    { id: "openai/gpt-test", model: { api: "openai-completions", provider: "openai", id: "gpt-test" } },
    { id: "anthropic/claude-test", model: { api: "anthropic-messages", provider: "anthropic", id: "claude-test" } },
  ]),
}));

// The auth single-store resolver auto-detects ON from the dev machine's real
// ~/.1p state and would redirect key storage to the canonical store.
// Force per-agent resolution before the first path resolution (the decision is
// cached per-process). Mirrors src/secrets/apply.test.ts.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

type RespondCall = [boolean, unknown?, { code: string; message: string }?];

function call(method: string, params: Record<string, unknown>) {
  const respond = vi.fn();
  const broadcast = vi.fn();
  const handler = apiKeysHandlers[method];
  return {
    respond,
    broadcast,
    run: async () =>
      await handler({
        params,
        respond: respond as never,
        context: { broadcast } as never,
        client: null,
        req: { type: "req", id: "req-1", method },
        isWebchatConnect: () => false,
      }),
  };
}

const ok = (respond: ReturnType<typeof vi.fn>) => respond.mock.calls[0] as RespondCall | undefined;

async function createKey(params: Record<string, unknown> = { name: "key" }) {
  const created = call("apikeys.create", params);
  await created.run();
  return created;
}

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "api-keys-rpc-"));
  // Contacts live in orchestration.db. Its test override also repoints
  // 1p.db, so it goes first and 1p.db is set after it.
  setOrchestrationDbPathForTests(join(root, "orchestration.db"));
  setPlayerOneDbPathForTests(join(root, "1p.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(root, { recursive: true, force: true });
});

describe("apikeys.create", () => {
  it("rejects invalid params with INVALID_REQUEST and persists nothing", async () => {
    for (const params of [
      { name: "   " },
      { name: 42 },
      { name: "x", scopes: "completions" },
      { name: "x", scopes: [] },
      { name: "x", scopes: ["bogus"] },
      { name: "x", scopes: ["completions", "responses"] },
      { name: "x", expiresAt: Date.now() - 1_000 },
      { name: "x", expiresAt: 1.5 },
      { name: "x", expiresAt: "tomorrow" },
      { name: "x", unexpected: true },
    ]) {
      const { respond, broadcast, run } = call("apikeys.create", params);
      await run();
      expect(ok(respond)?.[0]).toBe(false);
      expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(broadcast).not.toHaveBeenCalled();
    }
    const listed = call("apikeys.list", {});
    await listed.run();
    expect((ok(listed.respond)![1] as { keys: unknown[] }).keys).toHaveLength(0);
  });

  it("returns the plaintext token once, a redacted record, and broadcasts", async () => {
    const { respond, broadcast, run } = call("apikeys.create", { name: "  cli key  " });
    await run();
    expect(ok(respond)?.[0]).toBe(true);
    const payload = ok(respond)?.[1] as { record: Record<string, unknown>; token: string };
    expect(payload.token.startsWith(API_KEY_TOKEN_PREFIX)).toBe(true);
    expect(payload.record["name"]).toBe("cli key"); // Trimmed.
    expect(payload.record["scopes"]).toEqual(["completions"]); // Default scope.
    expect(payload.record["keyPrefix"]).toBe(payload.token.slice(0, 12));
    for (const field of ["token", "keyHash", "key_hash"]) {
      expect(field in payload.record).toBe(false);
    }
    expect(broadcast).toHaveBeenCalledWith("apikeys.changed", {}, { dropIfSlow: true });
  });

  it("makes a harness key with its own contact: channel mcp, the key id as address, an agent the operator verified", async () => {
    const { respond, broadcast, run } = call("apikeys.create", {
      name: "Claude Code (laptop)",
      scopes: ["mcp.read", "mcp.chat"],
    });
    await run();
    expect(ok(respond)?.[0]).toBe(true);
    const payload = ok(respond)?.[1] as {
      record: { id: string; scopes: string[]; contactId: string };
      token: string;
      contactId: string;
    };
    expect(payload.record.scopes).toEqual(["mcp.read", "mcp.chat"]);
    expect(payload.contactId).toBe(payload.record.contactId);
    expect(resolveApiKeyByToken(payload.token)).toMatchObject({ id: payload.record.id, contactId: payload.contactId });

    const channel = findChannelContactRef({ channel: MCP_KEY_CONTACT_CHANNEL, address: payload.record.id });
    expect(channel).toMatchObject({
      contactId: payload.contactId,
      isAgent: true,
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    expect(getContact(payload.contactId)).toMatchObject({ displayName: "Claude Code (laptop)", kind: "external" });
    expect(broadcast).toHaveBeenCalledWith("apikeys.changed", {}, { dropIfSlow: true });
  });

  it("gives every harness key a contact of its own, and a model key none", async () => {
    const first = await createKey({ name: "same name", scopes: ["mcp.read"] });
    const second = await createKey({ name: "same name", scopes: ["mcp.read"] });
    const model = await createKey({ name: "model" });
    const contactOf = (created: Awaited<ReturnType<typeof createKey>>) =>
      (ok(created.respond)![1] as { record: { contactId: string | null } }).record.contactId;
    expect(contactOf(first)).toBeTruthy();
    expect(contactOf(second)).toBeTruthy();
    expect(contactOf(first)).not.toBe(contactOf(second));
    expect(contactOf(model)).toBeNull();
    expect("contactId" in (ok(model.respond)![1] as object)).toBe(false);
  });

  it("refuses mixed, owner-only and service scope sets before making a key or a contact", async () => {
    for (const scopes of [
      ["mcp.read", "completions"],
      ["mcp.owner"],
      ["mcp.owner", "mcp.read"],
      ["mcp.model"],
      ["mcp.model", "mcp.read"],
      ["history.read"],
      ["phone-line"],
      ["mcp.read", "mcp.bogus"],
    ]) {
      const { respond, broadcast, run } = call("apikeys.create", { name: "x", scopes });
      await run();
      expect(ok(respond)?.[0], JSON.stringify(scopes)).toBe(false);
      expect(ok(respond)?.[2]?.code, JSON.stringify(scopes)).toBe(ErrorCodes.INVALID_REQUEST);
      expect(broadcast).not.toHaveBeenCalled();
    }
    const listed = call("apikeys.list", {});
    await listed.run();
    expect((ok(listed.respond)![1] as { keys: unknown[] }).keys).toHaveLength(0);
  });

  it("accepts mcp.owner beside mcp.chat", async () => {
    const created = await createKey({ name: "owner", scopes: ["mcp.chat", "mcp.owner"] });
    expect(ok(created.respond)?.[0]).toBe(true);
  });

  it("accepts mcp.model beside mcp.chat", async () => {
    const created = await createKey({ name: "model", scopes: ["mcp.chat", "mcp.model"] });
    expect(ok(created.respond)?.[0]).toBe(true);
  });

  it("accepts an explicit scope list and a future expiry", async () => {
    const expiresAt = Date.now() + 60_000;
    const { respond, run } = call("apikeys.create", {
      name: "scoped",
      scopes: ["completions"],
      expiresAt,
    });
    await run();
    expect(ok(respond)?.[0]).toBe(true);
    const payload = ok(respond)?.[1] as { record: { scopes: string[]; expiresAt: number } };
    expect(payload.record.scopes).toEqual(["completions"]);
    expect(payload.record.expiresAt).toBe(expiresAt);
  });
});

describe("apikeys.list", () => {
  it("returns an empty list before any key exists", async () => {
    const { respond, run } = call("apikeys.list", {});
    await run();
    expect(ok(respond)?.[0]).toBe(true);
    expect((ok(respond)![1] as { keys: unknown[] }).keys).toEqual([]);
  });

  it("lists every key newest first, in the redacted record shape", async () => {
    const first = await createKey({ name: "first" });
    await createKey({ name: "second" });
    await createKey({ name: "third" });
    const firstId = (ok(first.respond)![1] as { record: { id: string } }).record.id;
    await call("apikeys.revoke", { id: firstId }).run(); // Revoked rows stay listed.

    const { respond, run } = call("apikeys.list", {});
    await run();
    const { keys } = ok(respond)![1] as { keys: Array<Record<string, unknown>> };
    expect(
      keys.map((key) => key["name"]).toSorted((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)),
    ).toEqual(["first", "second", "third"]);
    expect(Number(keys[0]["createdAt"])).toBeGreaterThanOrEqual(Number(keys[1]["createdAt"]));
    expect(Number(keys[1]["createdAt"])).toBeGreaterThanOrEqual(Number(keys[2]["createdAt"]));
    for (const key of keys) {
      expect(Object.keys(key).toSorted()).toEqual([
        // The contact a harness key speaks as, null on every other key.
        "contactId",
        "createdAt",
        "expiresAt",
        "id",
        "keyPrefix",
        "lastUsedAt",
        "name",
        "revokedAt",
        "scopes",
        // Whether the runtime keeps a preview of this key, NOT the preview
        // itself: a boolean setting (api-keys-store.ts:25). The exact-key match
        // stays exact on purpose -- this record is the redacted shape, so a
        // field arriving here should fail until someone has looked at it.
        "storePreview",
        "useCount",
      ]);
    }
    const revoked = keys.find((key) => key["id"] === firstId);
    expect(revoked?.["revokedAt"]).not.toBeNull();
  });
});

describe("apikeys.revoke", () => {
  it("revokes a harness key and leaves its contact, so history stays attributed", async () => {
    const created = await createKey({ name: "lost laptop", scopes: ["mcp.read"] });
    const { record, token } = ok(created.respond)![1] as { record: { id: string; contactId: string }; token: string };
    const revoked = call("apikeys.revoke", { id: record.id });
    await revoked.run();
    expect(ok(revoked.respond)?.[0]).toBe(true);
    expect(resolveApiKeyByToken(token)).toBeNull();
    expect(getContact(record.contactId)).toMatchObject({ displayName: "lost laptop" });
    expect(findChannelContactRef({ channel: MCP_KEY_CONTACT_CHANNEL, address: record.id })?.contactId).toBe(
      record.contactId,
    );
  });

  it("revokes a key once and broadcasts; a second revoke errors", async () => {
    const created = await createKey();
    const id = (ok(created.respond)![1] as { record: { id: string } }).record.id;

    const revoked = call("apikeys.revoke", { id });
    await revoked.run();
    expect(ok(revoked.respond)?.[0]).toBe(true);
    expect(ok(revoked.respond)?.[1]).toEqual({ ok: true });
    expect(revoked.broadcast).toHaveBeenCalledWith("apikeys.changed", {}, { dropIfSlow: true });

    const again = call("apikeys.revoke", { id });
    await again.run();
    expect(ok(again.respond)?.[0]).toBe(false);
    expect(ok(again.respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(again.broadcast).not.toHaveBeenCalled();
  });

  it("errors for unknown and missing ids", async () => {
    for (const params of [{ id: "ak_missing" }, { id: "  " }, {}]) {
      const { respond, broadcast, run } = call("apikeys.revoke", params);
      await run();
      expect(ok(respond)?.[0]).toBe(false);
      expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(broadcast).not.toHaveBeenCalled();
    }
  });
});

describe("apikeys.reissue", () => {
  type Answer = {
    record: { id: string; name: string; contactId: string | null; keyPrefix: string };
    token: string;
    contactId?: string;
  };

  it("gives a harness key a new secret once: the old one stops working, the new one works, and the contact stays", async () => {
    const created = await createKey({ name: "Claude Code (laptop)", scopes: ["mcp.read", "mcp.chat"] });
    const first = ok(created.respond)![1] as Answer;

    const reissued = call("apikeys.reissue", { id: first.record.id });
    await reissued.run();
    expect(ok(reissued.respond)?.[0]).toBe(true);
    const second = ok(reissued.respond)![1] as Answer;
    expect(second.token.startsWith(API_KEY_TOKEN_PREFIX)).toBe(true);
    expect(second.token).not.toBe(first.token);
    expect(second.record).toMatchObject({
      id: first.record.id,
      name: "Claude Code (laptop)",
      contactId: first.record.contactId,
    });
    expect(second.record.keyPrefix).toBe(second.token.slice(0, 12));
    expect(second.contactId).toBe(first.record.contactId);
    expect(JSON.stringify(second.record)).not.toContain(second.token);
    expect(reissued.broadcast).toHaveBeenCalledWith("apikeys.changed", {}, { dropIfSlow: true });

    expect(resolveApiKeyByToken(first.token)).toBeNull();
    expect(resolveApiKeyByToken(second.token)).toMatchObject({
      id: first.record.id,
      contactId: first.record.contactId,
    });
    // The contact is the same one, still filed under the key id: the harness
    // keeps speaking as itself, and its history stays attributed.
    expect(getContact(first.record.contactId!)).toMatchObject({ displayName: "Claude Code (laptop)" });
    expect(findChannelContactRef({ channel: MCP_KEY_CONTACT_CHANNEL, address: first.record.id })?.contactId).toBe(
      first.record.contactId,
    );
    const listed = call("apikeys.list", {});
    await listed.run();
    expect((ok(listed.respond)![1] as { keys: unknown[] }).keys).toHaveLength(1);
  });

  it("refuses a revoked or unknown key, and a missing id, without broadcasting", async () => {
    const created = await createKey({ name: "lost laptop", scopes: ["mcp.read"] });
    const { record, token } = ok(created.respond)![1] as Answer;
    await call("apikeys.revoke", { id: record.id }).run();

    for (const params of [{ id: record.id }, { id: "ak_missing" }, { id: "  " }, {}]) {
      const { respond, broadcast, run } = call("apikeys.reissue", params);
      await run();
      expect(ok(respond)?.[0], JSON.stringify(params)).toBe(false);
      expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(broadcast).not.toHaveBeenCalled();
    }
    // The revoked key stays revoked: no new secret was minted for it.
    expect(resolveApiKeyByToken(token)).toBeNull();
  });

  it("will not reissue a key a Player One service holds", async () => {
    const service = createApiKey({ name: "search-indexer history reader", scopes: ["history.read"] });
    const { respond, broadcast, run } = call("apikeys.reissue", { id: service.record.id });
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(broadcast).not.toHaveBeenCalled();
    expect(resolveApiKeyByToken(service.token)?.id).toBe(service.record.id);
  });
});

describe("endpoints.list", () => {
  it("returns every endpoint descriptor an external app may call, with the routes it declares", async () => {
    const { respond, run } = call("endpoints.list", {});
    await run();
    expect(ok(respond)?.[0]).toBe(true);
    const { endpoints } = ok(respond)![1] as { endpoints: Array<Record<string, unknown>> };
    const listed = PROTOCOL_PROXY_ENDPOINTS.filter((endpoint) => endpoint.callers === undefined);
    expect(endpoints).toHaveLength(listed.length);
    for (const [index, endpoint] of listed.entries()) {
      const descriptor = endpoints[index];
      expect(descriptor).toMatchObject({
        id: endpoint.id,
        label: endpoint.label,
        wire: endpoint.wire,
        translate: endpoint.translate,
        basePath: endpoint.basePath,
        modelsPath: endpoint.modelsPath,
        scope: "completions",
        enabled: true, // No proxy config in the isolated test home -> default on.
      });
      // A route an endpoint does not have is absent, not present-and-empty:
      // the UI decides which quickstart to show by asking whether it is there.
      for (const route of ["completionsPath", "responsesPath", "messagesPath", "countTokensPath"] as const) {
        expect(descriptor[route], `${endpoint.id}.${route}`).toBe(endpoint[route]);
      }
    }
  });

  // The Gemini surface serves Arc's own Gemini CLI sessions alone (`callers: "own-harness"`): no external app's key opens
  // it, so Admin > LLM Endpoints does not offer it.
  it("leaves out an endpoint only Arc's own harnesses may call", async () => {
    const { respond, run } = call("endpoints.list", {});
    await run();
    const { endpoints } = ok(respond)![1] as { endpoints: Array<Record<string, unknown>> };
    expect(endpoints.map((entry) => entry["id"])).toEqual(["openai", "anthropic", "anthropic-any"]);
  });

  it("counts models per endpoint, because a strict one serves fewer", async () => {
    const { respond, run } = call("endpoints.list", {});
    await run();
    const { endpoints } = ok(respond)![1] as { endpoints: Array<Record<string, unknown>> };
    const byId = new Map(endpoints.map((entry) => [entry["id"], entry["modelCount"]]));
    expect(byId.get("openai")).toBe(2);
    expect(byId.get("anthropic-any")).toBe(2);
    // Only the Anthropic-wire row of the two fixtures.
    expect(byId.get("anthropic")).toBe(1);
  });

  it("is a pure read: it never broadcasts", async () => {
    const { broadcast, run } = call("endpoints.list", {});
    await run();
    expect(broadcast).not.toHaveBeenCalled();
  });
});
