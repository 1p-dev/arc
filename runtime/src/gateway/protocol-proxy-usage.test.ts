import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  deleteAccountPool,
  writeAccountPool,
} from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import type { UsageSummary } from "../infra/provider-usage.types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { insertSeatKeyRow } from "../seat-keys/store.js";
import { createApiKey, ensureHistoryReadServiceApiKey, revokeApiKey } from "./api-keys-store.js";
import type { ResolvedGatewayAuth } from "./auth.js";

const usageMocks = vi.hoisted(() => ({
  loadProviderUsageSummaryCached: vi.fn<(opts?: { force?: boolean }) => Promise<UsageSummary>>(),
}));

vi.mock("../infra/provider-usage.js", () => ({
  loadProviderUsageSummaryCached: usageMocks.loadProviderUsageSummaryCached,
}));

import { handleProtocolProxyHttpRequest } from "./protocol-proxy-http.js";
import { handleProtocolProxyUsageRequest } from "./protocol-proxy-usage.js";

const GATEWAY_AUTH: ResolvedGatewayAuth = {
  mode: "token",
  token: "gw-test-secret",
  password: undefined,
  allowTailscale: false,
};

function makeReq(params: { method?: string; url: string; headers?: Record<string, string> }): IncomingMessage {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = params.method ?? "GET";
  req.url = params.url;
  req.headers = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    req.headers[k.toLowerCase()] = v;
  }
  req.complete = true;
  req.push(null);
  return req;
}

function makeRes(): {
  res: ServerResponse;
  status: () => number;
  header: (name: string) => string | string[] | undefined;
  rawText: () => string;
  json: () => Record<string, unknown>;
} {
  let raw = "";
  const headers = new Map<string, string | string[]>();
  const stub = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), value);
      return stub;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    write(chunk: string | Buffer) {
      raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      }
      stub.headersSent = true;
      stub.writableEnded = true;
      return stub;
    },
    on() {
      return stub;
    },
    once() {
      return stub;
    },
    off() {
      return stub;
    },
    removeListener() {
      return stub;
    },
    destroy() {
      stub.destroyed = true;
      return stub;
    },
  };
  const res = stub as unknown as ServerResponse;
  return {
    res,
    status: () => res.statusCode,
    header: (name: string) => headers.get(name.toLowerCase()),
    rawText: () => raw,
    json: () => JSON.parse(raw) as Record<string, unknown>,
  };
}

function makeUsageSummary(): UsageSummary {
  return {
    updatedAt: 1_765_810_000_000,
    providers: [
      {
        provider: "anthropic",
        displayName: "Claude (Personal)",
        profileId: "anthropic:default-a1",
        accountLabel: "personal-default@example.com",
        accountId: "org_default_secret",
        viaRef: "ref-default-a1",
        viaLabel: "CLIProxyAPI",
        status: "active",
        stale: false,
        observedAt: 1_765_809_900_000,
        lastSuccessAt: 1_765_809_900_000,
        windows: [{ label: "Week", usedPercent: 88, resetAt: 1_766_300_000_000 }],
      },
      {
        provider: "anthropic",
        displayName: "Claude (1p)",
        profileId: "anthropic:1p-a2",
        accountLabel: "owner@example.com",
        accountId: "org_123",
        viaRef: "ref-a1",
        viaLabel: "CLIProxyAPI",
        status: "active",
        stale: false,
        observedAt: 1_765_809_990_000,
        lastSuccessAt: 1_765_809_990_000,
        error: "sk-secret-upstream-err",
        refreshIssue: {
          message: "secret-refresh-error-body",
          observedAt: 1_765_809_995_000,
        },
        balance: { label: "Credit", amount: "42.00", currency: "USD" },
        extraUsage: {
          enabled: true,
          canServe: true,
          monthlyLimit: 500,
          usedCredits: 120,
          currency: "USD",
          disabledReason: "secret-extra-reason",
        },
        limitsReached: [{ label: "5h", resetAt: 1_765_820_000_000 }],
        windows: [
          {
            label: "5h",
            usedPercent: 12,
            resetAt: 1_765_820_000_000,
            dimensions: [
              {
                metric: "amount",
                currency: "USD",
                limit: "100.00",
                used: "42.00",
                remaining: "58.00",
                usedPercent: 42,
              },
            ],
          },
          { label: "Week", usedPercent: 41, resetAt: 1_766_300_000_000, accountWide: true },
        ],
      },
      {
        provider: "anthropic",
        displayName: "Claude (G1)",
        profileId: "anthropic:g1-a3",
        accountLabel: "g1-account@example.com",
        status: "cooling",
        stale: false,
        windows: [{ label: "Week", usedPercent: 99, resetAt: 1_766_300_000_000 }],
      },
    ],
  };
}

let tempDir = "";

function seedPools(): void {
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder: ["anthropic:default-a1"],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "1p-only",
    name: "1p-only",
    isDefault: false,
    accountOrder: ["anthropic:1p-a2"],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: ["anthropic:g1-a3"],
    strategy: { kind: "inherit" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  tempDir = mkdtempSync(join(tmpdir(), "p1-proxy-usage-"));
  setPlayerOneDbPathForTests(join(tempDir, "1p.db"));
  setRoutingDbPathForTests(join(tempDir, "routing.db"));
  seedPools();
  usageMocks.loadProviderUsageSummaryCached.mockResolvedValue(makeUsageSummary());
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  setRoutingDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("GET /proxy/usage", () => {
  it("returns only the calling key's bound pool accounts, calls cached summary with force: false, and strips all PII and credit figures", async () => {
    const { token } = createApiKey({ name: "fold-indexer", poolId: "1p-only" });

    const out = makeRes();
    const handled = await handleProtocolProxyHttpRequest(
      makeReq({
        method: "GET",
        url: "/proxy/usage",
        headers: { authorization: `Bearer ${token}` },
      }),
      out.res,
      { auth: GATEWAY_AUTH },
    );

    expect(handled).toBe(true);
    expect(out.status()).toBe(200);
    expect(out.header("cache-control")).toBe("private, max-age=30");
    expect(usageMocks.loadProviderUsageSummaryCached).toHaveBeenCalledTimes(1);
    expect(usageMocks.loadProviderUsageSummaryCached).toHaveBeenCalledWith({ force: false });

    const body = out.json();
    expect(body).toEqual({
      updatedAt: 1_765_810_000_000,
      pool: {
        id: "1p-only",
        name: "1p-only",
        status: "ok",
        accountCount: 1,
      },
      accounts: [
        {
          index: 0,
          provider: "anthropic",
          status: "active",
          stale: false,
          observedAt: 1_765_809_990_000,
          lastSuccessAt: 1_765_809_990_000,
          windows: [
            { label: "5h", usedPercent: 12, resetAt: 1_765_820_000_000 },
            { label: "Week", usedPercent: 41, resetAt: 1_766_300_000_000, accountWide: true },
          ],
          limitsReached: [{ label: "5h", resetAt: 1_765_820_000_000 }],
          extraUsageCanServe: true,
        },
      ],
    });

    // Strict PII & secret/monetary leak assertions across the entire serialized JSON body.
    const serialized = out.rawText();
    for (const forbidden of [
      "anthropic:1p-a2",
      "anthropic:default-a1",
      "anthropic:g1-a3",
      "owner@example.com",
      "personal-default@example.com",
      "g1-account@example.com",
      "org_123",
      "ref-a1",
      "CLIProxyAPI",
      "sk-secret-upstream-err",
      "secret-refresh-error-body",
      "secret-extra-reason",
      "42.00",
      "500",
      "120",
      "USD",
      "profileId",
      "accountLabel",
      "accountId",
      "viaRef",
      "viaLabel",
      "balance",
      "monthlyLimit",
      "usedCredits",
      "dimensions",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("scopes an unbound completions key to Default Pool only (accepting x-api-key)", async () => {
    const { token } = createApiKey({ name: "unbound-caller" });

    const out = makeRes();
    const handled = await handleProtocolProxyHttpRequest(
      makeReq({
        method: "GET",
        url: "/proxy/usage",
        headers: { "x-api-key": token },
      }),
      out.res,
      { auth: GATEWAY_AUTH },
    );

    expect(handled).toBe(true);
    expect(out.status()).toBe(200);
    const body = out.json() as {
      pool: { id: string; accountCount: number };
      accounts: Array<{ windows: Array<{ usedPercent: number }> }>;
    };
    expect(body.pool.id).toBe("default");
    expect(body.pool.accountCount).toBe(1);
    expect(body.accounts).toHaveLength(1);
    expect(body.accounts[0]?.windows[0]?.usedPercent).toBe(88);
    expect(out.rawText()).not.toContain("personal-default@example.com");
  });

  it("refuses gateway tokens, revoked/expired/MCP/service keys, seat keys, wrong methods, and internal headers", async () => {
    // 1. Gateway bearer token -> 401
    const gwRes = makeRes();
    await handleProtocolProxyHttpRequest(
      makeReq({ url: "/proxy/usage", headers: { authorization: `Bearer ${GATEWAY_AUTH.token}` } }),
      gwRes.res,
      { auth: GATEWAY_AUTH },
    );
    expect(gwRes.status()).toBe(401);

    // 2. Revoked completions key -> 401
    const revoked = createApiKey({ name: "revoked-key" });
    revokeApiKey(revoked.record.id);
    const revRes = makeRes();
    await handleProtocolProxyHttpRequest(
      makeReq({ url: "/proxy/usage", headers: { authorization: `Bearer ${revoked.token}` } }),
      revRes.res,
      { auth: GATEWAY_AUTH },
    );
    expect(revRes.status()).toBe(401);

    // 3. Expired completions key -> 401
    const expired = createApiKey({ name: "expired-key", expiresAt: Date.now() - 1_000 });
    const expRes = makeRes();
    await handleProtocolProxyHttpRequest(
      makeReq({ url: "/proxy/usage", headers: { authorization: `Bearer ${expired.token}` } }),
      expRes.res,
      { auth: GATEWAY_AUTH },
    );
    expect(expRes.status()).toBe(401);

    // 4. MCP key -> 401
    const mcp = createApiKey({ name: "mcp-key", scopes: ["mcp.read"], contactId: "contact_mcp_1" });
    const mcpRes = makeRes();
    await handleProtocolProxyHttpRequest(
      makeReq({ url: "/proxy/usage", headers: { authorization: `Bearer ${mcp.token}` } }),
      mcpRes.res,
      { auth: GATEWAY_AUTH },
    );
    expect(mcpRes.status()).toBe(401);

    // 5. Service history.read key -> 401
    const svc = ensureHistoryReadServiceApiKey();
    const svcRes = makeRes();
    await handleProtocolProxyHttpRequest(
      makeReq({ url: "/proxy/usage", headers: { authorization: `Bearer ${svc.token}` } }),
      svcRes.res,
      { auth: GATEWAY_AUTH },
    );
    expect(svcRes.status()).toBe(401);

    // 6. Seat key -> refused at auth/handler (401 when seat gate refuses, 403 when authenticated seat reaches handler)
    const seatKey = createApiKey({ name: "seat-key" });
    await insertSeatKeyRow({
      keyId: seatKey.record.id,
      claimId: "claim_1",
      resource: "harness:claude",
      sessionKey: "agent:main:acp:1",
      agentId: "main",
      projectId: "default",
      vaultItemId: "",
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    });
    const seatHttpRes = makeRes();
    await handleProtocolProxyHttpRequest(
      makeReq({ url: "/proxy/usage", headers: { authorization: `Bearer ${seatKey.token}` } }),
      seatHttpRes.res,
      { auth: GATEWAY_AUTH },
    );
    expect([401, 403]).toContain(seatHttpRes.status());

    const seatDirectRes = makeRes();
    await handleProtocolProxyUsageRequest(seatDirectRes.res, {
      apiKeyId: seatKey.record.id,
      deps: {
        policyDeps: {
          caller: {
            keyId: seatKey.record.id,
            harness: "claude",
            sessionKey: "agent:main:acp:1",
          },
        },
      },
    });
    expect(seatDirectRes.status()).toBe(403);
    expect((seatDirectRes.json().error as { type: string }).type).toBe("permission_error");

    // 7. POST /proxy/usage -> 405 with Allow: GET
    const live = createApiKey({ name: "live-key" });
    const postRes = makeRes();
    await handleProtocolProxyHttpRequest(
      makeReq({ method: "POST", url: "/proxy/usage", headers: { authorization: `Bearer ${live.token}` } }),
      postRes.res,
      { auth: GATEWAY_AUTH },
    );
    expect(postRes.status()).toBe(405);
    expect(postRes.header("allow")).toBe("GET");

    // 8. Internal routing header -> 400
    const hdrRes = makeRes();
    await handleProtocolProxyHttpRequest(
      makeReq({
        url: "/proxy/usage",
        headers: {
          authorization: `Bearer ${live.token}`,
          "x-player-one-agent-id": "main",
        },
      }),
      hdrRes.res,
      { auth: GATEWAY_AUTH },
    );
    expect(hdrRes.status()).toBe(400);

    expect(usageMocks.loadProviderUsageSummaryCached).not.toHaveBeenCalled();
  });

  it("fails closed with 404 when a bound pool was deleted and 503 when routing.db or api_keys cannot be read", async () => {
    const { record, token } = createApiKey({ name: "fold-deleted", poolId: "1p-only" });

    // 1. Delete bound pool -> 404 (never Default Pool!)
    deleteAccountPool("1p-only");
    const deletedRes = makeRes();
    await handleProtocolProxyHttpRequest(
      makeReq({ url: "/proxy/usage", headers: { authorization: `Bearer ${token}` } }),
      deletedRes.res,
      { auth: GATEWAY_AUTH },
    );
    expect(deletedRes.status()).toBe(404);
    expect((deletedRes.json().error as { type: string }).type).toBe("not_found_error");
    expect(usageMocks.loadProviderUsageSummaryCached).not.toHaveBeenCalled();

    // 2. Real unreadable routing.db -> 503 (never 404 "missing" or 200 Default Pool!)
    const corruptRoutingPath = join(tempDir, "corrupt-routing.db");
    writeFileSync(corruptRoutingPath, "not-a-sqlite-database");
    setRoutingDbPathForTests(corruptRoutingPath);
    const unreadablePoolRes = makeRes();
    await handleProtocolProxyUsageRequest(unreadablePoolRes.res, {
      apiKeyId: record.id,
    });
    expect(unreadablePoolRes.status()).toBe(503);
    expect((unreadablePoolRes.json().error as { type: string }).type).toBe("overloaded_error");

    // 3. Real api_keys SQLite read fault (rename pool_id column so SELECT throws) -> 503 (never 200 Default Pool!)
    setRoutingDbPathForTests(join(tempDir, "routing.db"));
    getPlayerOneDb().exec(`ALTER TABLE api_keys RENAME COLUMN pool_id TO broken_pool_id`);
    const unreadableKeyRes = makeRes();
    await handleProtocolProxyUsageRequest(unreadableKeyRes.res, {
      apiKeyId: record.id,
    });
    expect(unreadableKeyRes.status()).toBe(503);
    expect((unreadableKeyRes.json().error as { type: string }).type).toBe("overloaded_error");
    expect(usageMocks.loadProviderUsageSummaryCached).not.toHaveBeenCalled();
  });
});
