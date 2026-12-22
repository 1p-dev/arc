import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { connectOk, installGatewayTestHooks, startServerWithClient } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

/** Every log record as one string, off the logger's own transport seam. */
const records: string[] = [];
let logDirectory: string;
let unregisterLog: () => void;

beforeAll(() => {
  logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-connection-log-"));
  unregisterLog = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

/** The gateway test hooks silence the logger when they reset; turn it back on once the server is up. */
function captureInfoLogs() {
  setLoggerOverride({ level: "info", consoleLevel: "silent", file: path.join(logDirectory, "gateway.log") });
  records.length = 0;
}

afterAll(() => {
  unregisterLog();
  resetLogger();
  fs.rmSync(logDirectory, { recursive: true, force: true });
});

async function waitForRecord(match: (record: string) => boolean): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const found = records.find(match);
    if (found) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no matching log record among ${records.length}`);
}

describe("gateway connection log", () => {
  // Support has to tie a busy or vanished connection to a client: every
  // successful connect and every close of a connected client writes one line.
  test("writes one connect line and one close line naming the client, without its address", async () => {
    const started = await startServerWithClient("shared-operator-token");
    captureInfoLogs();
    try {
      const hello = (await connectOk(started.ws, { device: null })) as unknown as { server: { connId: string } };
      const connId = hello.server.connId;
      expect(typeof connId).toBe("string");

      const connected = await waitForRecord((r) => r.includes(`connected conn=${connId} `));
      expect(connected).toMatch(/client=\S+ mode=\S+ v=\S+ platform=\S+ role=operator device=none /);
      expect(connected).toContain(" ua=");
      expect(connected).not.toMatch(/remote=|127\.0\.0\.1|::1|shared-operator-token/);

      started.ws.close();
      const closed = await waitForRecord((r) => r.includes("disconnected code=") && r.includes(` conn=${connId} `));
      expect(closed).toMatch(/durationMs=\d+/);
      expect(closed).not.toMatch(/remote=|127\.0\.0\.1|::1|shared-operator-token/);

      expect(records.filter((r) => r.includes(`connected conn=${connId} `))).toHaveLength(1);
      expect(records.filter((r) => r.includes("disconnected code=") && r.includes(` conn=${connId} `))).toHaveLength(1);
    } finally {
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });
});
