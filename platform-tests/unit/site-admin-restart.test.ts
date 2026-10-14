import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #540: `site_admin restart` used to send a raw SIGUSR1 and answer "Runtime
 * restart triggered" whatever the runtime then did with it -- which, with runs
 * in flight, was to defer it silently for up to five minutes and, on a second
 * call, to queue a second restart behind the first. It now goes through the
 * runtime's restart scheduler and says what actually happened.
 */

const sched = vi.hoisted(() => ({ schedule: vi.fn() }));

// The double names the module the code IMPORTS. site_admin is a runtime module
// now and dynamically imports `infra/restart.js` directly; a double of the old
// `player-one/plugin-sdk/gateway-restart` seam is inert against it. `importOriginal`
// keeps the rest of that module real -- a bare factory would blank the other
// restart exports the graph needs.
vi.mock("../../runtime/src/infra/restart.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  scheduleGatewaySigusr1Restart: (opts: unknown) => sched.schedule(opts),
}));

import { createSiteAdminTool } from "../../runtime/src/agents/tools/site-admin.js";

let tempDir: string;
const savedEnv: Record<string, string | undefined> = {};

function parse(result: unknown): Record<string, any> {
  const record = result as { content?: Array<{ text?: string }> } | Record<string, any>;
  if (record && typeof record === "object" && Array.isArray((record as any).content)) {
    return JSON.parse((record as any).content[0]?.text ?? "{}");
  }
  return record as Record<string, any>;
}

const baseScheduled = {
  ok: true,
  pid: 4242,
  signal: "SIGUSR1" as const,
  delayMs: 0,
  mode: "emit" as const,
  coalesced: false,
  cooldownMsApplied: 0,
};

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "site-admin-restart-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(tempDir, "1p.json");
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  sched.schedule.mockReset();
  // execute() reads the live config before dispatching any action.
  fs.mkdirSync(tempDir, { recursive: true });
  fs.writeFileSync(
    path.join(tempDir, "1p.json"),
    `${JSON.stringify({ agents: { defaultAgentId: "main" }, gateway: { port: 18789 } }, null, 2)}\n`,
  );
});

describe("site_admin restart reports what the scheduler did (#540)", () => {
  it("asks the gateway scheduler and reports an immediate restart as triggered now", async () => {
    sched.schedule.mockReturnValue({ ...baseScheduled });

    const result = parse(
      await createSiteAdminTool().execute("t1", { action: "restart", reason: "load acpx" }),
    );

    expect(sched.schedule).toHaveBeenCalledWith({ delayMs: 0, reason: "site_admin: load acpx" });
    expect(result.error).toBeUndefined();
    expect(result.restarting).toBe(true);
    expect(result.scheduled).toMatchObject({ coalesced: false, delayMs: 0 });
    expect(result.message).toMatch(/triggered now/);
  });

  it("says the restart is queued behind in-flight work, and for how long at most", async () => {
    sched.schedule.mockReturnValue({
      ...baseScheduled,
      delayMs: 300_000,
      deferred: true,
      deferredPendingCount: 4,
    });

    const result = parse(await createSiteAdminTool().execute("t1", { action: "restart" }));

    expect(sched.schedule).toHaveBeenCalledWith({ delayMs: 0, reason: "site_admin" });
    expect(result.restarting).toBe(true);
    expect(result.message).toMatch(/queued: 4 operation\(s\) are in flight/);
    expect(result.message).toMatch(/at most 300s/);
    expect(result.message).toMatch(/Do not send another restart/);
    expect(result.message).not.toMatch(/triggered now/);
  });

  it("says a second request joined the restart already waiting on in-flight work", async () => {
    sched.schedule.mockReturnValue({
      ...baseScheduled,
      delayMs: 118_000,
      coalesced: true,
      deferred: true,
      deferredPendingCount: 2,
    });

    const result = parse(await createSiteAdminTool().execute("t1", { action: "restart" }));

    expect(result.message).toMatch(/already waiting for 2 in-flight operation\(s\)/);
    expect(result.message).toMatch(/this request joined it/);
  });

  it("says a request joined a restart that is already scheduled", async () => {
    sched.schedule.mockReturnValue({ ...baseScheduled, delayMs: 1_500, coalesced: true });

    const result = parse(await createSiteAdminTool().execute("t1", { action: "restart" }));

    expect(result.message).toMatch(/already scheduled/);
  });

  it("reports a scheduler failure instead of claiming a restart", async () => {
    sched.schedule.mockImplementation(() => {
      throw new Error("commands.restart is disabled");
    });

    const result = parse(await createSiteAdminTool().execute("t1", { action: "restart" }));

    expect(result.restarting).toBeUndefined();
    expect(result.error).toBe("restart_failed");
    expect(result.message).toMatch(/commands.restart is disabled/);
  });
});
