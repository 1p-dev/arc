/**
 * Loopback fake of Anthropic's OAuth endpoints for the account-pools E2E test.
 *
 * Only Anthropic's HTTP surface is faked:
 * - `POST /v1/oauth/token` (authorization_code + refresh_token exchange)
 * - `GET /api/oauth/profile` (distinct account identity per auth code so each
 *   sign-in allocates its own `anthropic:...` profile)
 * - `GET /api/oauth/usage` (healthy empty usage response so background polls
 *   never leave loopback)
 * - `GET /control/exchanges` (redacted log of token exchanges for test assertions)
 *
 * Test-only: reached exclusively through `fake-anthropic-oauth.preload.mjs`,
 * loaded via `NODE_OPTIONS="--import=..."` when `account-pools-ui.harness.ts`
 * spawns the test runtime. No production code reads or honours any override.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";

export type FakeOAuthExchangeRecord = {
  grantType: string;
  codeTag: string;
  email: string;
  at: number;
};

export type FakeAnthropicOAuthServer = {
  baseUrl: string;
  port: number;
  exchanges: () => FakeOAuthExchangeRecord[];
  stop: () => Promise<void>;
};

type FakeAccount = {
  tag: string;
  uuid: string;
  email: string;
  displayName: string;
  orgUuid: string;
  orgName: string;
};

function sanitizeTag(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "account";
}

function accountForTag(tag: string): FakeAccount {
  const safe = sanitizeTag(tag);
  return {
    tag: safe,
    uuid: `fake-anthropic-acct-${safe}`,
    email: `${safe}@fake-anthropic.test`,
    displayName: `Fake Claude ${safe}`,
    orgUuid: `fake-anthropic-org-${safe}`,
    orgName: `Fake Org ${safe}`,
  };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export async function startFakeAnthropicOAuthServer(): Promise<FakeAnthropicOAuthServer> {
  const tokensToAccounts = new Map<string, FakeAccount>();
  const refreshToAccounts = new Map<string, FakeAccount>();
  const exchanges: FakeOAuthExchangeRecord[] = [];
  let seq = 0;

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "POST" && url.pathname === "/v1/oauth/token") {
        const body = await readJsonBody(req);
        const grantType = typeof body.grant_type === "string" ? body.grant_type : "";

        let account: FakeAccount | undefined;
        if (grantType === "authorization_code") {
          const code = typeof body.code === "string" ? body.code.trim() : "";
          const verifier = typeof body.code_verifier === "string" ? body.code_verifier.trim() : "";
          if (!code || !verifier) {
            writeJson(res, 400, { error: "invalid_request", error_description: "missing code or code_verifier" });
            return;
          }
          account = accountForTag(code);
        } else if (grantType === "refresh_token") {
          const refresh = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
          account = refreshToAccounts.get(refresh);
          if (!account) {
            writeJson(res, 400, { error: "invalid_grant" });
            return;
          }
        } else {
          writeJson(res, 400, { error: "unsupported_grant_type" });
          return;
        }

        seq += 1;
        const accessToken = `fake-test-access-${account.tag}-${seq}`; // secret-scan-ok: inert loopback test fixture value
        const refreshToken = `fake-test-refresh-${account.tag}-${seq}`; // secret-scan-ok: inert loopback test fixture value
        tokensToAccounts.set(accessToken, account);
        refreshToAccounts.set(refreshToken, account);
        exchanges.push({
          grantType,
          codeTag: account.tag,
          email: account.email,
          at: Date.now(),
        });

        writeJson(res, 200, {
          token_type: "Bearer",
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: 3600,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/oauth/profile") {
        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : ""; // secret-scan-ok: parses Bearer header in loopback test server
        const account = tokensToAccounts.get(token);
        if (!account) {
          writeJson(res, 401, { error: { type: "authentication_error", message: "unknown fake token" } });
          return;
        }
        writeJson(res, 200, {
          account: {
            uuid: account.uuid,
            email: account.email,
            full_name: account.displayName,
            display_name: account.displayName,
            has_claude_pro: true,
            has_claude_max: false,
          },
          organization: {
            uuid: account.orgUuid,
            name: account.orgName,
            organization_type: "claude_pro",
          },
          application: {
            name: "claude-code",
          },
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/oauth/usage") {
        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : ""; // secret-scan-ok: parses Bearer header in loopback test server
        if (!tokensToAccounts.has(token)) {
          writeJson(res, 401, { error: { type: "authentication_error", message: "unknown fake token" } });
          return;
        }
        writeJson(res, 200, {
          five_hour: {
            utilization: 5,
            resets_at: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
          },
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/control/exchanges") {
        writeJson(res, 200, { count: exchanges.length, exchanges });
        return;
      }

      writeJson(res, 404, { error: "not_found" });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    port: addr.port,
    exchanges: () => [...exchanges],
    stop: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
