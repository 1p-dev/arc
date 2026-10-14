import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import { closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import { registerOne } from "../../runtime/src/agents/tools/dynamic/registrar.js";
import type { DynamicToolDefinition } from "../../runtime/src/agents/tools/dynamic/schema.js";
import { writeDefinition } from "../../runtime/src/agents/tools/dynamic/storage.js";

// Regression: the registered factory used to CAPTURE the definition at
// registration time, so a tool_test verification stamp (written to disk +
// re-registered) never reached sessions constructed from an earlier factory
// instance -- jailed agents kept hitting `unverified_tool` on tools the owner
// had just verified (live incident 2026-07-02, main session d08769f9). The
// factory now re-reads the definition from disk at call time.

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

function def(status: "pending" | "verified"): DynamicToolDefinition {
  return {
    name: "sandbox_stale_probe",
    description: "staleness regression probe",
    input_schema: { type: "object", properties: {} },
    impl: { kind: "http", method: "GET", url: "http://127.0.0.1:9/x", timeout_ms: 200 },
    response: { fields: [] },
    availableToAgents: ["jailbot"],
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
    verification: status === "pending"
      ? { status: "pending" }
      : { status: "verified", testedAt: "2026-07-02T00:00:00Z", mode: "live", by: "main" },
  } as DynamicToolDefinition;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "registrar-stale-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) savedEnv[k] = process.env[k];
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  fs.writeFileSync(
    path.join(dir, "1p.json"),
    JSON.stringify({ agents: { list: [{ id: "jailbot", sandbox: { mode: "all" } }] } }),
  );
  invalidateSandboxCache();
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // Windows: release the SQLite handle before unlinking the temp dir.
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
  invalidateSandboxCache();
  setCatalogue([]);
});

describe("registrar factory does not serve a stale definition snapshot", () => {
  it("a verification stamp written after registration is honoured by the OLD factory", async () => {
    // Register while PENDING and capture the factory the way runtime holds it.
    let captured: ((ctx: unknown) => any) | undefined;
    const api = {
      registerTool: (f: (ctx: unknown) => unknown) => { captured = f as (ctx: unknown) => any; },
      logger: { info: () => {}, warn: () => {} },
    };
    await writeDefinition(def("pending"));
    expect(registerOne(api, def("pending"))).toBe(true);
    expect(captured).toBeDefined();

    // A jailed caller constructed from this factory: refused while pending.
    const tool = captured!({ agentId: "jailbot", sessionKey: "agent:jailbot:x" }) as {
      execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
    };
    const refused = JSON.parse((await tool.execute("t1", {})).content[0].text);
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe("unverified_tool");

    // Owner verifies: the stamp lands on disk (markVerified writes + re-registers,
    // but sessions may still construct from the OLD factory -- same `tool` object).
    await writeDefinition(def("verified"));

    const after = JSON.parse((await tool.execute("t2", {})).content[0].text);
    // Proceeds past the gate to the (dead) upstream -- anything but unverified_tool.
    expect(after.error).not.toBe("unverified_tool");
  });
});
