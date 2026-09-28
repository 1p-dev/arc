// An export whose directory vanishes while it builds fails cleanly (v0.3.271).
//
// The release battery for v0.3.271 caught an uncaught `ENOENT` from an export still
// building after `backup-gateway-rpc.test.ts` removed its temp directory. In the gateway
// the same thing (the state directory swept, a disk unmounted, an operator's `rm`) is an
// uncaught exception that ends the process, and the export also never left `building`:
// the zip part's output stream had no `error` listener until it was finalized, and the
// finalize then waited for a `close` that had already gone by. An export runs detached
// from the request that started it, so its failures must end in its own record.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import type { ExportRecord } from "../../runtime/src/backup/registry.js";

const { setOrchestrationDbPathForTests, closeOrchestrationDb } = await import(
  "../../runtime/src/easy-db/orchestration-store.js"
);
const { setEasyDbPathForTests, closeEasyDb } = await import("../../runtime/src/easy-db/database.js");
const { backupsDir, startExport } = await import("../../runtime/src/backup/export.js");
const { getExport } = await import("../../runtime/src/backup/registry.js");
const { listAudit } = await import("../../runtime/src/backup/audit.js");
const { configureSkillRoots, configureSystemSkillRoots } = await import("../../runtime/src/backup/pack.js");

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-export-failure-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "nested", "test.db"));
  setEasyDbPathForTests(nodePath.join(tmpDir, "nested", "easy.db"));
  // A shared skill on disk, so the export has an entry to write and opens a zip part.
  const skillsDir = nodePath.join(tmpDir, "custom-skills");
  nodeFs.mkdirSync(nodePath.join(skillsDir, "demo-skill"), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(skillsDir, "demo-skill", "SKILL.md"), "---\nname: demo-skill\n---\n\nA demo skill.\n");
  configureSkillRoots([skillsDir]);
  configureSystemSkillRoots([nodePath.join(tmpDir, "system-skills")]);
});

afterEach(() => {
  closeOrchestrationDb();
  closeEasyDb();
  setOrchestrationDbPathForTests(null);
  setEasyDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

async function waitForExport(id: string, timeoutMs = 10_000): Promise<ExportRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rec = getExport(id);
    if (rec && rec.status !== "building") {
      return rec;
    }
    if (Date.now() > deadline) {
      throw new Error(`export ${id} never left "building" (status ${rec?.status ?? "missing"})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("an export whose directory vanishes while it builds", () => {
  it("is marked failed with the error, audited and completed, and throws nothing uncaught", async () => {
    const uncaught: unknown[] = [];
    const record = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on("uncaughtException", record);
    process.on("unhandledRejection", record);
    try {
      const completed: ExportRecord[] = [];
      const exportId = startExport({
        selection: { skills: "all" },
        scope: { kind: "global" },
        flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
        actor: "tester",
        platformVersion: "test",
        onPartFinalized: async ({ filename }) => ({ serveToken: `tok-${filename}` }), // secret-scan-ok (test fixture)
        onComplete: (rec) => completed.push(rec),
      });
      // `startExport` returns at the build's first await, after it created the export's
      // directory and before any zip part opened. Removing the directory here is the
      // teardown (or the sweep, or the `rm`) landing in exactly that window.
      const exportDir = nodePath.join(backupsDir(), exportId);
      expect(nodeFs.existsSync(exportDir)).toBe(true);
      nodeFs.rmSync(exportDir, { recursive: true, force: true });

      const rec = await waitForExport(exportId);
      expect(rec.status).toBe("failed");
      expect(rec.error).toContain("ENOENT");
      expect(listAudit(100, 0, { action: "export.failed" }).map((entry) => entry.targetId)).toEqual([exportId]);
      expect(completed).toEqual([expect.objectContaining({ status: "failed" })]);

      // Let any late stream event land before counting.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", record);
      process.off("unhandledRejection", record);
    }
  });

  it("control: the same export with its directory left alone is ready", async () => {
    const exportId = startExport({
      selection: { skills: "all" },
      scope: { kind: "global" },
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      actor: "tester",
      platformVersion: "test",
      onPartFinalized: async ({ filename }) => ({ serveToken: `tok-${filename}` }), // secret-scan-ok (test fixture)
    });
    const rec = await waitForExport(exportId);
    expect(rec.status, rec.error ?? "no error").toBe("ready");
  });
});
