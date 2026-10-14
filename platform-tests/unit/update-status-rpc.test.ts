import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  resetUpdateGateTargetForTest,
  setUpdateGateTarget,
} from "../../runtime/src/infra/boot-state.js";
import { platformStatusHandlers } from "../../runtime/src/gateway/server-methods/platform-status.js";
import { updateDbPath } from "../../runtime/src/update-gate/index.js";

const originalDevFakeProvider = process.env.PLAYER_ONE_DEV_FAKE_PROVIDER;

describe("update.clear RPC", () => {
  let tmpDir: string;
  // The seven methods are core handlers now (plugin-migration chunk 23); this
  // suite drives them as the ws layer would, with the two fields they read.
  const handlers = {
    get: (name: string) => (ctx: any) =>
      (platformStatusHandlers[name] as (opts: any) => Promise<void> | void)(ctx),
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "update-status-rpc-"));
    // The gate target moved off the bare globals into the boot-state slot
    // (infra/boot-state.ts); the dev-preview handle below is still a global.
    setUpdateGateTarget(tmpDir, "1.2.3");
  });

  afterEach(() => {
    resetUpdateGateTargetForTest();
    delete (globalThis as any).__updateGateDevPreview;
    if (originalDevFakeProvider === undefined) delete process.env.PLAYER_ONE_DEV_FAKE_PROVIDER;
    else process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = originalDevFakeProvider;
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

  it("records a durable main-agent reminder before skipping an update", async () => {
    fs.mkdirSync(path.dirname(updateDbPath(tmpDir)), { recursive: true });
    fs.writeFileSync(
      updateDbPath(tmpDir),
      `${JSON.stringify({ lastVersion: "1.0.0", updatedAt: "2026-01-01T00:00:00.000Z" })}\n`,
    );
    fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# Main agent\n\nExisting instructions.\n");
    const responses: Array<{ ok: boolean; payload: any }> = [];
    const invokeSkip = () => handlers.get("update.skip")!({
      params: {},
      respond(ok: boolean, payload: any) {
        responses.push({ ok, payload });
      },
    });

    await invokeSkip();
    await invokeSkip();

    expect(responses[0]).toMatchObject({
      ok: true,
      payload: {
        ok: true,
        fromVersion: "1.0.0",
        lastVersion: "1.2.3",
        outcome: "operator-deferred",
        alreadySkipped: false,
      },
    });
    expect(responses[1]).toMatchObject({
      ok: true,
      payload: { alreadySkipped: true },
    });
    const agents = fs.readFileSync(path.join(tmpDir, "AGENTS.md"), "utf8");
    const reminder =
      "Update from 1.0.0 -> 1.2.3 was skipped and must be resumed as soon as possible.";
    expect(agents.startsWith(`${reminder}\n# Main agent`)).toBe(true);
    expect(agents.match(new RegExp(reminder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(updateDbPath(tmpDir), "utf8"))).toMatchObject({
      lastVersion: "1.2.3",
      clearedOutcome: "operator-deferred",
      clearedReason: "operator-skipped-update-1.0.0-to-1.2.3",
    });
  });

  it("runs the dev preview against an isolated workspace", async () => {
    process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
    const responses: Array<{ ok: boolean; payload: any }> = [];
    const invoke = (method: string, params: Record<string, unknown> = {}) => handlers.get(method)!({
      params,
      respond(ok: boolean, payload: any) {
        responses.push({ ok, payload });
      },
    });

    await invoke("update.dev.preview", { fromVersion: "0.3.56", toVersion: "0.3.87" });
    await invoke("update.status");

    expect(responses[0]).toMatchObject({
      ok: true,
      payload: { active: true, reloadRequired: true },
    });
    expect(responses[1]).toMatchObject({
      ok: true,
      payload: {
        pending: true,
        lastVersion: "0.3.56",
        currentVersion: "0.3.87",
        devPreview: true,
      },
    });

    await invoke("update.skip");
    const previewWorkspace = path.join(tmpDir, ".1p", "dev-update-preview");
    const previewAgents = fs.readFileSync(path.join(previewWorkspace, "AGENTS.md"), "utf8");
    expect(previewAgents).toMatch(
      /^Update from 0\.3\.56 -> 0\.3\.87 was skipped and must be resumed as soon as possible\./,
    );
    expect(fs.existsSync(path.join(tmpDir, "AGENTS.md"))).toBe(false);
    expect(responses[2]).toMatchObject({
      ok: true,
      payload: { outcome: "operator-deferred", devPreview: true },
    });

    await invoke("update.status");
    expect(responses[3]).toMatchObject({
      ok: true,
      payload: { pending: false, clearedOutcome: "operator-deferred", devPreview: true },
    });
  });
});
