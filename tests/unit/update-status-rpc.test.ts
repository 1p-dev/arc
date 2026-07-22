import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { registerStatusRpcs } from "../../plugin/src/rpc/status.js";
import { updateDbPath } from "../../plugin/src/update-gate.js";

describe("update.clear RPC", () => {
  let tmpDir: string;
  const handlers = new Map<string, (ctx: any) => Promise<void>>();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "update-status-rpc-"));
    handlers.clear();
    (globalThis as any).__updateGateMainWorkspace = tmpDir;
    (globalThis as any).__updateGateCurrentVersion = "1.2.3";
    registerStatusRpcs({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      registerGatewayMethod(name: string, handler: (ctx: any) => Promise<void>) {
        handlers.set(name, handler);
      },
    } as any);
  });

  afterEach(() => {
    delete (globalThis as any).__updateGateMainWorkspace;
    delete (globalThis as any).__updateGateCurrentVersion;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("records an operator-deferred terminal result before releasing the gate", async () => {
    fs.mkdirSync(path.dirname(updateDbPath(tmpDir)), { recursive: true });
    fs.writeFileSync(
      updateDbPath(tmpDir),
      `${JSON.stringify({ lastVersion: "1.0.0", updatedAt: "2026-01-01T00:00:00.000Z" })}\n`,
    );
    let response: { ok: boolean; payload: any } | undefined;

    await handlers.get("update.clear")!({
      params: {},
      respond(ok: boolean, payload: any) {
        response = { ok, payload };
      },
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        ok: true,
        lastVersion: "1.2.3",
        outcome: "operator-deferred",
        clearedReason: "operator-continued-to-site",
      },
    });
    expect(JSON.parse(fs.readFileSync(updateDbPath(tmpDir), "utf8"))).toMatchObject({
      lastVersion: "1.2.3",
      clearedOutcome: "operator-deferred",
      clearedReason: "operator-continued-to-site",
    });
  });
});
