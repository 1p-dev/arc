// `skills.update` over RPC must be able to write on a booted runtime (#664),
// and since 2026-10-02 it is a `mutateConfigFile` mutation of the fresh config.
//
// Same class as `agents.create`: the candidate is spread out of `loadConfig()`,
// which on a gateway is the provenance-free runtime snapshot, so
// `writeConfigFile` finds no source baseline and refuses. What makes this member
// worse than the agents ones is the second half -- `skills.update` has NO
// conflict handling at all, so the `ConfigWriteConflictError` is not turned into
// a typed RPC error: it escapes the handler, and the caller gets whatever the
// dispatcher makes of a rejected handler promise rather than a sentence naming a
// remedy.
//
// The fixture is the one that measured the create (`withBootedGateway`), so the
// two members are compared on identical ground.
import fsSync from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fires immediately after a write baseline is read. `skills.update` writes
 * through `mutateConfigFile`, which reads the file under the config lock, then
 * the baseline, then writes: an edit made here comes from outside the lock, the
 * only kind that can still overtake the write. The cases assert the hook fired,
 * so they cannot pass on a build where the write reads no baseline at all.
 */
const baselineReadHook = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
  calls: 0,
  /** Options every `writeConfigFile` the handler makes was given, in order. */
  writeOptions: [] as Array<Record<string, unknown> | undefined>,
}));

import * as io from "../../config/io.js";
import { setRuntimeConfigSnapshotRefreshHandler } from "../../config/io.js";
import { respondRefusals, withBootedGateway } from "../../test-utils/booted-gateway-config.js";
import { skillsHandlers } from "./skills.js";

function callSkillsUpdate(params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = skillsHandlers["skills.update"];
  if (!handler) {
    throw new Error("skills.update handler is unavailable");
  }
  const promise = Promise.resolve(
    handler({
      req: { type: "req", id: crypto.randomUUID(), method: "skills.update" },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as never,
    }),
  );
  return { promise, respond };
}

function readConfigDocument(configPath: string): {
  skills?: { entries?: Record<string, Record<string, unknown>> };
  logging?: { level?: string };
} {
  return JSON.parse(fsSync.readFileSync(configPath, "utf-8")) as ReturnType<typeof readConfigDocument>;
}

// Wrapped rather than replaced: everything below runs the REAL config I/O
// against a real file, and these two spies only record what passed through.
beforeEach(() => {
  baselineReadHook.afterRead = undefined;
  baselineReadHook.calls = 0;
  baselineReadHook.writeOptions = [];
  setRuntimeConfigSnapshotRefreshHandler(null);
  const realRead = io.readConfigFileSnapshotForWrite;
  const realWrite = io.writeConfigFile;
  vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
    const result = await realRead(...args);
    baselineReadHook.calls += 1;
    baselineReadHook.afterRead?.();
    return result;
  });
  vi.spyOn(io, "writeConfigFile").mockImplementation(async (...args) => {
    baselineReadHook.writeOptions.push(args[1] as Record<string, unknown> | undefined);
    return await realWrite(...args);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("skills.update on a booted gateway", () => {
  it("persists the entry instead of letting a raw write error escape the handler", async () => {
    await withBootedGateway(async ({ configPath }) => {
      const { promise, respond } = callSkillsUpdate({
        skillKey: "web-search",
        enabled: true,
        apiKey: "  secret-key  ",
        env: { REGION: " eu " },
      });

      // Named first and explicitly: at the broken head this REJECTS with
      // `ConfigWriteConflictError: Config write candidate has no source
      // baseline`, so the failure reads as the defect rather than as an
      // assertion about a respond call that never happened.
      await expect(promise).resolves.toBeUndefined();

      expect(respondRefusals(respond)).toEqual([]);
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          ok: true,
          skillKey: "web-search",
          config: expect.objectContaining({ enabled: true, apiKey: "secret-key" }),
        }),
        undefined,
      );

      const persisted = readConfigDocument(configPath);
      expect(persisted.skills?.entries?.["web-search"]).toMatchObject({
        enabled: true,
        apiKey: "secret-key",
        env: { REGION: "eu" },
      });
      // The bystander section is the control that the write went through the
      // normal projection rather than replacing the document.
      expect(persisted.logging?.level).toBe("info");
    });
  });

  it("keeps an overtaking writer's change to another key, and makes its own", async () => {
    // A writer outside the lock replaces the file between the update's read and
    // its write. The update loses that compare-and-swap, has written nothing,
    // re-reads and applies its change to what the other writer left: both land.
    await withBootedGateway(async ({ configPath }) => {
      baselineReadHook.afterRead = () => {
        baselineReadHook.afterRead = undefined;
        fsSync.writeFileSync(configPath, `${JSON.stringify({ logging: { level: "debug" } }, null, 2)}\n`, "utf-8");
      };

      const { promise, respond } = callSkillsUpdate({ skillKey: "web-search", enabled: true });
      await expect(promise).resolves.toBeUndefined();

      // The control: the overtaking edit has to have happened.
      expect(baselineReadHook.calls).toBeGreaterThanOrEqual(2);
      expect(respondRefusals(respond)).toEqual([]);
      expect(readConfigDocument(configPath).logging?.level).toBe("debug");
      expect(readConfigDocument(configPath).skills?.entries?.["web-search"]).toMatchObject({ enabled: true });
    });
  });

  it("says a real conflict is a conflict when the overtaking writer changed the same entry", async () => {
    // The refusal must survive the fix -- for a caller overtaken on the very key
    // it is changing it is the truth, and re-applying would put its value over
    // theirs. What it says is the typed UNAVAILABLE the caller can act on.
    await withBootedGateway(async ({ configPath }) => {
      const theirs = { skills: { entries: { "web-search": { enabled: false } } }, logging: { level: "info" } };
      baselineReadHook.afterRead = () => {
        baselineReadHook.afterRead = undefined;
        fsSync.writeFileSync(configPath, `${JSON.stringify(theirs, null, 2)}\n`, "utf-8");
      };

      const { promise, respond } = callSkillsUpdate({ skillKey: "web-search", enabled: true });
      await expect(promise).resolves.toBeUndefined();

      expect(baselineReadHook.calls).toBeGreaterThanOrEqual(1);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "UNAVAILABLE",
          message: expect.stringMatching(/another process was writing the config/iu),
        }),
      );
      // Nothing was changed, exactly as the message promises: their value stands.
      expect(readConfigDocument(configPath).skills?.entries?.["web-search"]).toEqual({ enabled: false });
    });
  });

  it("names itself in the write options so the audit line can attribute it", async () => {
    // The `Config overwrite:` and `agent-files:` journal lines carry `writer=`,
    // and every typed RPC write path read `writer=unlabelled` until #664.
    // Asserted on the write options rather than on the log text: the line is
    // suppressed under vitest, and the option is what the log reads.
    await withBootedGateway(async () => {
      const { promise } = callSkillsUpdate({ skillKey: "web-search", enabled: false });
      await promise;

      const options = baselineReadHook.writeOptions.at(-1);
      expect(options).toBeDefined();
      expect(options).toMatchObject({ writerLabel: "gateway/skills.update" });
      expect(options?.expectedConfigSource).toBeTruthy();
    });
  });
});
