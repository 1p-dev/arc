import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GatewayReaderHttpError,
  createGatewayHistoryReader,
  readGatewayApiKeyFile,
} from "../gateway-client.js";

const tempDirs = new Set<string>();
const servers = new Set<http.Server>();

afterEach(async () => {
  await Promise.all([...servers].map(closeServer));
  servers.clear();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe("GatewayHistoryReader", () => {
  it("uses the bounded reader routes and rereads the credential before every request", async () => {
    const root = makeTempDir();
    const keyFile = path.join(root, "history-read.token");
    const firstToken = apiKey("a");
    const secondToken = apiKey("b");
    fs.writeFileSync(keyFile, `${firstToken}\n`);
    const requests: Array<{ url: string; authorization?: string }> = [];
    const server = await startServer((request, response) => {
      requests.push({
        url: request.url ?? "",
        authorization: request.headers.authorization,
      });
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname === "/sessions/catalog") {
        const sessionKey = url.searchParams.get("sessionKey") ?? "session:a";
        sendJson(response, {
          sessions: [{
            sessionKey,
            sessionId: "id-a",
            updatedAt: 1_700_000_000_000,
            rev: "rev-a",
            lineage: "lineage-a",
            title: "A title",
            excluded: false,
          }],
          ...(url.searchParams.has("cursor") ? {} : { nextCursor: "cursor-2" }),
        });
        return;
      }
      if (url.pathname.endsWith("/history")) {
        sendJson(response, {
          sessionKey: "session:a",
          items: [{ role: "user", content: "hello", __playerOne: { id: "e5", seq: 5, ts: 5 } }],
          hasMore: false,
          rev: "rev-a",
          lineage: "lineage-a",
          totalCount: 5,
          latestSeq: 5,
        });
        return;
      }
      if (url.pathname.endsWith("/reports")) {
        // The runtime's record shape: native-compaction sourced, so no
        // reportEntryId and a fully nullable covered range.
        sendJson(response, {
          sessionKey: "session:a",
          reports: [{
            sessionKey: "session:a",
            operationId: "op-a",
            compactionEntryId: "compact-a",
            coveredRange: {
              firstEntryId: "e1",
              lastEntryId: "e4",
              firstTurnNo: 1,
              lastTurnNo: 2,
              fromTs: 1,
              toTs: 4,
            },
            report: "summary",
            createdAt: "2026-08-02T12:00:00.000Z",
          }],
          eventuallyConsistent: true,
        });
        return;
      }
      response.writeHead(404).end();
    });
    const reader = createGatewayHistoryReader({
      baseUrl: serverUrl(server),
      apiKeyFile: keyFile,
      timeoutMs: 1_000,
    });

    const catalog = await reader.listCatalogPage();
    fs.writeFileSync(keyFile, `${secondToken}\n`);
    const exact = await reader.getCatalogSession("session:a");
    const history = await reader.readHistoryPage("session:a", 4);
    const reports = await reader.readReports("session:a");

    expect(catalog.nextCursor).toBe("cursor-2");
    // A gateway older than the searchable marks sends no flag, and the page says nothing either.
    expect(catalog).not.toHaveProperty("searchableMarks");
    expect(exact?.sessionKey).toBe("session:a");
    expect(history.items).toHaveLength(1);
    expect(reports.reports[0]?.operationId).toBe("op-a");
    expect(reports.skippedReports).toEqual([]);
    expect(requests.map((entry) => entry.authorization)).toEqual([
      `Bearer ${firstToken}`,
      `Bearer ${secondToken}`,
      `Bearer ${secondToken}`,
      `Bearer ${secondToken}`,
    ]);
    expect(requests.map((entry) => entry.url)).toEqual([
      "/sessions/catalog?limit=200",
      "/sessions/catalog?sessionKey=session%3Aa",
      "/sessions/session%3Aa/history?after=4&limit=1000",
      "/sessions/session%3Aa/reports",
    ]);
  });

  it("accepts detail-less reports and skips malformed rows instead of failing the page", async () => {
    // Regression for report_entry_id_invalid (shakedown-20260816-2000): the
    // runtime stopped serving reportEntryId when reports became derived from
    // native compaction entries, and the old strict parse failed the whole
    // page -- which aborted every full reindex that touched a session with a
    // compaction report.
    const root = makeTempDir();
    const keyFile = path.join(root, "history-read.token");
    fs.writeFileSync(keyFile, apiKey("r"));
    const server = await startServer((_request, response) => {
      sendJson(response, {
        sessionKey: "session:a",
        reports: [
          {
            // A detail-less native compaction: covered range fully null.
            sessionKey: "session:a",
            operationId: "op-null-range",
            compactionEntryId: "compact-1",
            coveredRange: {
              firstEntryId: null,
              lastEntryId: null,
              firstTurnNo: null,
              lastTurnNo: null,
              fromTs: null,
              toTs: null,
            },
            report: "detail-less summary",
            createdAt: "2026-08-02T12:00:00.000Z",
          },
          {
            // Malformed: empty report body.
            sessionKey: "session:a",
            operationId: "op-bad",
            compactionEntryId: "compact-2",
            coveredRange: {},
            report: "",
            createdAt: "2026-08-02T12:00:00.000Z",
          },
          "not-an-object",
        ],
        eventuallyConsistent: true,
      });
    });
    const reader = createGatewayHistoryReader({
      baseUrl: serverUrl(server),
      apiKeyFile: keyFile,
      timeoutMs: 1_000,
    });

    const reports = await reader.readReports("session:a");

    expect(reports.reports).toHaveLength(1);
    expect(reports.reports[0]).toEqual({
      sessionKey: "session:a",
      operationId: "op-null-range",
      compactionEntryId: "compact-1",
      coveredRange: {
        firstEntryId: null,
        lastEntryId: null,
        fromTs: null,
        toTs: null,
      },
      report: "detail-less summary",
      createdAt: "2026-08-02T12:00:00.000Z",
    });
    expect(reports.skippedReports).toEqual([
      { ref: "op-bad", reason: "report_body_invalid" },
      { ref: "#2", reason: "report_invalid" },
    ]);
  });

  it("reads throughSeq from a gateway that sends it and tolerates one that does not", async () => {
    const root = makeTempDir();
    const keyFile = path.join(root, "history-read.token");
    fs.writeFileSync(keyFile, apiKey("h"));
    const pages: Array<Record<string, unknown>> = [
      { throughSeq: 1_000 },
      {},
      { throughSeq: -4 },
      { throughSeq: "1000" },
    ];
    const server = await startServer((_request, response) => {
      sendJson(response, {
        sessionKey: "session:a",
        items: [],
        hasMore: true,
        rev: "rev-a",
        lineage: "lineage-a",
        totalCount: 2_000,
        latestSeq: 2_000,
        ...pages.shift(),
      });
    });
    const reader = createGatewayHistoryReader({
      baseUrl: serverUrl(server),
      apiKeyFile: keyFile,
      timeoutMs: 1_000,
    });

    expect((await reader.readHistoryPage("session:a", 0)).throughSeq).toBe(1_000);
    // An older gateway, or a value that is not a seq: absent, never a parse error.
    expect(await reader.readHistoryPage("session:a", 0)).not.toHaveProperty("throughSeq");
    expect(await reader.readHistoryPage("session:a", 0)).not.toHaveProperty("throughSeq");
    expect(await reader.readHistoryPage("session:a", 0)).not.toHaveProperty("throughSeq");
  });

  it("keeps the valid rows of a catalogue page and names the malformed ones", async () => {
    // One bad row failed the whole page, and with it every run.
    const root = makeTempDir();
    const keyFile = path.join(root, "history-read.token");
    fs.writeFileSync(keyFile, apiKey("c"));
    const goodRow = {
      sessionKey: "session:good",
      sessionId: "id-good",
      updatedAt: 1_700_000_000_000,
      rev: "rev-good",
      reportsRev: "0",
      lineage: null,
      title: null,
      excluded: false,
    };
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const exact = url.searchParams.get("sessionKey");
      const badRow = { ...goodRow, sessionKey: "session:bad", rev: "" };
      if (exact) {
        sendJson(response, { sessions: [exact === "session:bad" ? badRow : goodRow] });
        return;
      }
      sendJson(response, {
        sessions: [goodRow, badRow, { ...goodRow, sessionKey: 42 }],
        nextCursor: "next",
      });
    });
    const reader = createGatewayHistoryReader({
      baseUrl: serverUrl(server),
      apiKeyFile: keyFile,
      timeoutMs: 1_000,
    });

    const page = await reader.listCatalogPage();

    expect(page.sessions.map((row) => row.sessionKey)).toEqual(["session:good"]);
    expect(page.invalidRows).toEqual([
      { sessionKey: "session:bad", reason: "catalog_rev_invalid" },
      { sessionKey: null, reason: "catalog_session_key_invalid" },
    ]);
    expect(page.nextCursor).toBe("next");
    // An exact lookup must never read a malformed row as "no such session":
    // the missing-scope sweep deletes a session's documents on that answer.
    await expect(reader.getCatalogSession("session:bad")).rejects.toThrow("catalog_rev_invalid");
    expect((await reader.getCatalogSession("session:good"))?.sessionKey).toBe("session:good");
  });

  it("fails closed for missing, oversized and malformed credential files", () => {
    const root = makeTempDir();
    const missing = path.join(root, "missing.token");
    expect(() => readGatewayApiKeyFile(missing)).toThrow("gateway_reader_credential_unavailable");

    const oversized = path.join(root, "oversized.token");
    fs.writeFileSync(oversized, "x".repeat(513));
    expect(() => readGatewayApiKeyFile(oversized)).toThrow(
      "gateway_reader_credential_unavailable",
    );

    const malformed = path.join(root, "malformed.token");
    fs.writeFileSync(malformed, "operator-token");
    expect(() => readGatewayApiKeyFile(malformed)).toThrow(
      "gateway_reader_credential_unavailable",
    );
  });

  it("does not expose the credential or response body in HTTP errors", async () => {
    const root = makeTempDir();
    const keyFile = path.join(root, "history-read.token");
    const secret = apiKey("s");
    fs.writeFileSync(keyFile, secret);
    const server = await startServer((_request, response) => {
      response.writeHead(401, { "content-type": "text/plain" });
      response.end(`rejected ${secret}`);
    });
    const reader = createGatewayHistoryReader({
      baseUrl: serverUrl(server),
      apiKeyFile: keyFile,
      timeoutMs: 1_000,
    });

    const error = await reader.listCatalogPage().catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(GatewayReaderHttpError);
    expect(String(error)).not.toContain(secret);
    expect(String(error)).not.toContain("rejected");
  });

  it("aborts a stalled request at the configured deadline", async () => {
    const root = makeTempDir();
    const keyFile = path.join(root, "history-read.token");
    fs.writeFileSync(keyFile, apiKey("t"));
    const server = await startServer(() => undefined);
    const reader = createGatewayHistoryReader({
      baseUrl: serverUrl(server),
      apiKeyFile: keyFile,
      timeoutMs: 25,
    });

    await expect(reader.listCatalogPage()).rejects.toThrow("gateway_reader_timeout:/sessions/catalog");
  });
});

function makeTempDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-reader-"));
  tempDirs.add(root);
  return root;
}

function apiKey(character: string): string {
  return `ek_${character.repeat(43)}`;
}

async function startServer(
  handler: http.RequestListener,
): Promise<http.Server> {
  const server = http.createServer(handler);
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

function serverUrl(server: http.Server): string {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server has no port");
  return `http://127.0.0.1:${address.port}`;
}

function sendJson(response: http.ServerResponse, value: unknown): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function closeServer(server: http.Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  server.closeAllConnections();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
