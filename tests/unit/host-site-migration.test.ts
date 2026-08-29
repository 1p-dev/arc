import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// host-site.ts pulls in workspace + subagent runtime helpers we don't need for
// the migration logic. Stub them so importing the module stays light (same
// pattern as tests/unit/providers-tool.test.ts).
vi.mock("../../easyclaw/src/workspaces/manager.js", () => ({
  workspaceGet: async () => undefined,
}));
vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  // Full surface: this seam carries both the loopback client and the subagent
  // backends, so a factory naming only what this file stubs would blank the
  // rest for every other importer in the graph. Entries below override these.
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({ run: async () => ({}), close: async () => undefined }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import {
  __resetHostSiteStateForTests,
  ackHostSiteMigration,
  hostSiteMigrationStatus,
  initHostSite,
} from "../../easyclaw/src/agents/tools/host-site.js";

const MARKER = ".host-site-migration-v1.json";

async function freshDir(): Promise<string> {
  const dir = path.join(
    os.tmpdir(),
    `host-site-mig-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function writeRegistry(dir: string, obj: Record<string, unknown>): Promise<void> {
  await fs.writeFile(path.join(dir, "site-mounts.json"), JSON.stringify(obj, null, 2), "utf-8");
}

const legacyMount = { id: "a", workspaceId: "ws1", dirPath: "", createdAt: 1 }; // no `kind`
const currentMount = { id: "b", workspaceId: "ws2", dirPath: "", createdAt: 2, kind: "static" };

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => __resetHostSiteStateForTests());

describe("host-site migration nudge", () => {
  it("a fresh install (empty registry) self-marks done and never needs migration", async () => {
    const dir = await freshDir();
    initHostSite(dir);
    const status = await hostSiteMigrationStatus();
    expect(status.needed).toBe(false);
    expect(await exists(path.join(dir, MARKER))).toBe(true);
  });

  it("flags legacy (kind-less) records as needing migration, without writing the marker", async () => {
    const dir = await freshDir();
    await writeRegistry(dir, { a: legacyMount });
    initHostSite(dir);
    const status = await hostSiteMigrationStatus();
    expect(status).toEqual({ needed: true, legacyCount: 1 });
    expect(await exists(path.join(dir, MARKER))).toBe(false);
  });

  it("a registry where every record already has a kind self-marks done", async () => {
    const dir = await freshDir();
    await writeRegistry(dir, { b: currentMount });
    initHostSite(dir);
    expect((await hostSiteMigrationStatus()).needed).toBe(false);
    expect(await exists(path.join(dir, MARKER))).toBe(true);
  });

  it("ack stamps legacy mounts as static and stops the alert firing again", async () => {
    const dir = await freshDir();
    await writeRegistry(dir, { a: legacyMount, b: currentMount });
    initHostSite(dir);
    expect((await hostSiteMigrationStatus()).needed).toBe(true);

    const { stamped } = await ackHostSiteMigration();
    expect(stamped).toBe(1);
    expect(await exists(path.join(dir, MARKER))).toBe(true);

    // Re-load from disk: the legacy mount is now stamped, alert stays off.
    __resetHostSiteStateForTests();
    initHostSite(dir);
    expect((await hostSiteMigrationStatus()).needed).toBe(false);
  });
});
