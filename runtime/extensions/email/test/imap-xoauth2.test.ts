// XOAUTH2 end to end over a real socket (#723): a modern-auth mailbox that
// refuses LOGIN, a monitor whose account signs in with oauth2, and a token
// endpoint the sign-in token provider draws on. The fake server decodes the
// SASL initial response imapflow sends and accepts only the RFC form for the
// one bearer token the endpoint issued, so this is the proof that the string
// on the wire is `user=<u>\x01auth=Bearer <token>\x01\x01` and that the token
// in it is the one the endpoint minted.
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ImapMonitor, type ImapMonitorState } from "../src/inbound/imap-monitor.js";
import type { EmailAccessToken, EmailAccessTokenProvider, ResolvedEmailAccount } from "../src/types.js";
import { FakeImapServer } from "./fake-imap-server.js";

const USER = "ian@example.com";
const MAILBOX_CONNECTION = {
  source: "connection",
  provider: "player-one",
  adapter: "microsoft-365",
  id: "itm_m365",
} as const;

const FAST_POLICY = {
  transientDelaysMs: [1, 1],
  unknownDelaysMs: [1, 1],
  cooldownThresholdMs: 30 * 60_000,
  jitterRatio: 0,
  stableAfterMs: 50,
  watchCycleFloorMs: 60_000,
  watchCycleGraceMs: 0,
  watchCycleGraceJitterMs: 0,
  resumeWithinMs: 0,
} as const;

function oauthAccount(server: { host: string; port: number }): ResolvedEmailAccount {
  return {
    accountId: "m365",
    address: USER,
    displayName: "",
    auth: { mode: "oauth2", provider: "microsoft-365", connectionRef: MAILBOX_CONNECTION },
    inbound: {
      mode: "imap",
      imap: {
        host: server.host,
        port: server.port,
        secure: false,
        user: USER,
        pollIntervalMs: 20_000,
        useIdle: true,
        idleRefreshMs: 100,
        folder: "INBOX",
        processExisting: false,
      },
    },
    outbound: {
      smtp: { host: "smtp.office365.com", port: 587, secure: false, user: USER },
      replyToMode: "thread",
      from: `Ian <${USER}>`,
    },
    quoteStrip: true,
    filters: {
      requireDmarc: "off",
      rejectAutoSubmitted: true,
      rejectListUnsubscribe: false,
      allowFrom: [],
      blockSubject: [],
      blockBody: [],
      attachment: { maxSizeMb: 25, blockExt: [] },
      rateLimit: {},
    },
    bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
    resolvedSecrets: { inboundPass: "", outboundPass: "" },
  };
}

/**
 * A stand-in for the Microsoft token endpoint: answers the refresh-token
 * grant with a scripted access token and counts what it was asked. The
 * provider built on it is the shape the host wires in production, with the
 * gateway's refresh replaced by this endpoint.
 */
async function tokenEndpoint(tokens: string[]) {
  // secret-scan-ok: scripted fixture tokens
  const requests: URLSearchParams[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push(new URLSearchParams(body));
      const accessToken = tokens.shift(); // secret-scan-ok: scripted fixture token
      res.setHeader("Content-Type", "application/json");
      if (!accessToken) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      res.end(JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: accessToken }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("token endpoint: no address");
  const url = `http://127.0.0.1:${address.port}/tenant-id/oauth2/v2.0/token`;
  const provider: EmailAccessTokenProvider = async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "refresh-fixture" }).toString(), // secret-scan-ok: fixture
    });
    const payload = (await response.json()) as { access_token?: string; error?: string };
    if (!response.ok || !payload.access_token) {
      throw Object.assign(new Error("token endpoint refused the refresh"), { code: "OAUTH_RECONNECT_REQUIRED" });
    }
    return { accessToken: payload.access_token, expiresAt: Date.now() + 3_600_000 } satisfies EmailAccessToken; // secret-scan-ok: fixture
  };
  return {
    provider,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type Live = { monitor: ImapMonitor; server: FakeImapServer; endpoint: Awaited<ReturnType<typeof tokenEndpoint>> };
let live: Live | null = null;

afterEach(async () => {
  const current = live;
  live = null;
  if (!current) return;
  await current.monitor.stop();
  await current.server.close();
  await current.endpoint.close();
});

describe("ImapMonitor XOAUTH2 sign-in (real imapflow over a socket)", () => {
  it("signs in with the token the endpoint issued, never LOGIN, and watches the mailbox", async () => {
    const endpoint = await tokenEndpoint(["minted-access-token"]); // secret-scan-ok: fixture
    const server = new FakeImapServer({
      loginDisabled: true,
      xoauth2: { user: USER, accessToken: "minted-access-token" }, // secret-scan-ok: fixture
    });
    const address = await server.listen();
    const delivered: number[] = [];
    const states: ImapMonitorState[] = [];
    const monitor = new ImapMonitor(
      oauthAccount(address),
      async (msg) => {
        delivered.push(msg.uid);
      },
      { onState: (state) => states.push({ ...state }) },
      undefined,
      {},
      null,
      { retryPolicy: FAST_POLICY, accessToken: endpoint.provider }, // secret-scan-ok: a provider function
    );
    live = { monitor, server, endpoint };

    await monitor.start();
    await waitFor(() => server.idleCommands >= 1, "the first IDLE");

    // One token minted, one SASL exchange, in the RFC 7628 XOAUTH2 form.
    expect(endpoint.requests).toHaveLength(1);
    expect(endpoint.requests[0]!.get("grant_type")).toBe("refresh_token");
    expect(server.xoauth2Attempts).toEqual([`user=${USER}\x01auth=Bearer minted-access-token\x01\x01`]);
    expect(server.commandLog).toContain("AUTHENTICATE");
    expect(server.commandLog).not.toContain("LOGIN");

    // The session is a working one: mail that arrives during IDLE is ingested.
    server.append("From: a@b.c\r\nTo: ian@example.com\r\nSubject: hi\r\n\r\nhello");
    await waitFor(() => delivered.length === 1, "the appended message");
    expect(states.map((state) => state.phase)).not.toContain("failed");
  });

  it("fetches a fresh token for every connect, so a reconnect never reuses a stale one", async () => {
    const endpoint = await tokenEndpoint(["token-first-session", "token-second-session"]); // secret-scan-ok: fixture
    const server = new FakeImapServer({
      xoauth2: { user: USER, accessToken: "token-first-session" }, // secret-scan-ok: fixture
    });
    const address = await server.listen();
    const monitor = new ImapMonitor(oauthAccount(address), async () => {}, {}, undefined, {}, null, {
      retryPolicy: FAST_POLICY,
      accessToken: endpoint.provider, // secret-scan-ok: a provider function
    });
    live = { monitor, server, endpoint };
    await monitor.start();
    await waitFor(() => server.idleCommands >= 1, "the first IDLE");

    // The provider rotates the second time; the server now wants the new token.
    (server as unknown as { options: { xoauth2: { accessToken: string } } }).options.xoauth2.accessToken =
      "token-second-session";
    server.endSelectedSessions();
    await waitFor(() => server.xoauth2Attempts.length >= 2, "the reconnect's sign-in");
    expect(server.xoauth2Attempts[1]).toBe(`user=${USER}\x01auth=Bearer token-second-session\x01\x01`);
    expect(endpoint.requests).toHaveLength(2);
    await waitFor(() => server.connectionsAccepted >= 2 && server.idleCommands >= 2, "the second session's IDLE");
  });

  it("parks the account when the server refuses the token, as a sign-in failure the operator can act on", async () => {
    const endpoint = await tokenEndpoint(["minted-but-revoked"]); // secret-scan-ok: fixture
    const server = new FakeImapServer({
      xoauth2: { user: USER, accessToken: "a-different-token" }, // secret-scan-ok: fixture
    });
    const address = await server.listen();
    const states: ImapMonitorState[] = [];
    const monitor = new ImapMonitor(
      oauthAccount(address),
      async () => {},
      { onState: (state) => states.push({ ...state }) },
      undefined,
      {},
      null,
      { retryPolicy: FAST_POLICY, accessToken: endpoint.provider }, // secret-scan-ok: a provider function
    );
    live = { monitor, server, endpoint };
    await monitor.start();
    await monitor.waitForCompletion();

    expect(server.xoauth2Attempts).toEqual([`user=${USER}\x01auth=Bearer minted-but-revoked\x01\x01`]);
    const terminal = states.at(-1);
    expect(terminal).toMatchObject({ phase: "failed", failureKind: "authentication" });
    expect(terminal?.cause).toBe("connect sign-in refused: AUTHENTICATIONFAILED");
  });

  it("parks the account when the connection itself needs reconnecting, without opening a socket", async () => {
    const endpoint = await tokenEndpoint([]); // secret-scan-ok: fixture
    const server = new FakeImapServer({ xoauth2: { user: USER, accessToken: "never-issued" } }); // secret-scan-ok: fixture
    const address = await server.listen();
    const states: ImapMonitorState[] = [];
    const monitor = new ImapMonitor(
      oauthAccount(address),
      async () => {},
      { onState: (state) => states.push({ ...state }) },
      undefined,
      {},
      null,
      { retryPolicy: FAST_POLICY, accessToken: endpoint.provider }, // secret-scan-ok: a provider function
    );
    live = { monitor, server, endpoint };
    await monitor.start();
    await monitor.waitForCompletion();

    expect(server.connectionsAccepted).toBe(0);
    expect(states.at(-1)).toMatchObject({
      phase: "failed",
      failureKind: "authentication",
      cause: "connect sign-in refused: the mailbox connection needs to be reconnected",
    });
  });
});
