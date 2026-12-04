import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";

const projectWorld = vi.hoisted(() => ({
  projectBySession: new Map<string, string>(),
  projects: new Map<string, { id: string; name: string; allowedPools?: string[]; defaultPoolId?: string }>(),
}));

vi.mock("../projects/store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../projects/store.js")>();
  return {
    ...real,
    getSessionProjectId: (sessionKey: string) => projectWorld.projectBySession.get(sessionKey) ?? null,
    getProject: (id: string) => projectWorld.projects.get(id) ?? null,
  };
});

const { applySessionsPatchToStore } = await import("./sessions-patch.js");

const EMPTY_CFG = {} as PlayerOneConfig;
const SESSION = "agent:main:web:chat-1";
const CHILD = "agent:main:subagent:child-1";

describe("sessions-patch cross-payer pool guard (defense in depth)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-patch-pool-guard-"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "client-b",
      name: "Client B",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    projectWorld.projectBySession.clear();
    projectWorld.projects.clear();
    projectWorld.projects.set("proj-studio", {
      id: "proj-studio",
      name: "Studio Project",
      allowedPools: ["studio"],
      defaultPoolId: "studio",
    });
    projectWorld.projectBySession.set(SESSION, "proj-studio");
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allows an agent to assign a pool inside project.allowedPools", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: { sessionId: "s-1", updatedAt: 1 } as SessionEntry,
    };
    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "studio", initiatedBy: "agent" },
    });
    expect(result.ok).toBe(true);
    expect(store[SESSION]?.poolId).toBe("studio");
    expect(store[SESSION]?.poolAssignedBy).toBe("agent");
  });

  it("refuses an agent assigning a cross-payer pool and blocks spoofing operator or inherited authority", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: { sessionId: "s-1", updatedAt: 1, poolId: "studio", poolAssignedBy: "agent" } as SessionEntry,
    };

    const cross = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "client-b", initiatedBy: "agent" },
    });
    expect(cross.ok).toBe(false);
    if (!cross.ok) {
      expect(cross.error.message).toContain("cross_payer_confirmation_required");
    }

    const spoofOperator = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "client-b", poolAssignedBy: "operator", initiatedBy: "agent" },
    });
    expect(spoofOperator.ok).toBe(false);

    const spoofInherited = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "client-b", poolAssignedBy: "inherited", initiatedBy: "agent" },
    });
    expect(spoofInherited.ok).toBe(false);

    const upgradeAuthority = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolAssignedBy: "operator", initiatedBy: "agent" },
    });
    expect(upgradeAuthority.ok).toBe(false);

    // Session remains unchanged on the authorized pool.
    expect(store[SESSION]?.poolId).toBe("studio");
    expect(store[SESSION]?.poolAssignedBy).toBe("agent");
  });

  it("allows operator-approved cross-payer assignment and new child inheritance", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: { sessionId: "s-1", updatedAt: 1 } as SessionEntry,
    };

    const op = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "client-b", poolAssignedBy: "operator" },
    });
    expect(op.ok).toBe(true);
    expect(store[SESSION]?.poolId).toBe("client-b");
    expect(store[SESSION]?.poolAssignedBy).toBe("operator");

    const child = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: {
        key: CHILD,
        failIfExists: true,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(child.ok).toBe(true);
    expect(store[CHILD]?.poolId).toBe("client-b");
    expect(store[CHILD]?.poolAssignedBy).toBe("inherited");
  });
});
