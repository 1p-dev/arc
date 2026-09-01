// `skills.update` over RPC must be able to write on a booted gateway (#664).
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
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fires immediately after the handler reads its write baseline, and is how the
 * REAL-conflict case below makes that baseline genuinely stale. It hangs off the
 * baseline read rather than off `loadConfig()`: a hook on the load would clobber
 * the file BEFORE the baseline is taken, so the write would succeed against the
 * clobbered state instead of losing. The case asserts the hook actually fired,
 * so it cannot pass on a build where `skills.update` reads no baseline at all.
 */
const baselineReadHook = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
  calls: 0,
  /** Options every `writeConfigFile` the handler makes was given, in order. */
  writeOptions: [] as Array<Record<string, unknown> | undefined>,
}));

// Wrapped rather than replaced: everything below runs the REAL config I/O
// against a real file, and these two spies only record what passed through.
vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    readConfigFileSnapshotForWrite: async (
      ...args: Parameters<typeof actual.readConfigFileSnapshotForWrite>
    ) => {
      const result = await actual.readConfigFileSnapshotForWrite(...args);
      baselineReadHook.calls += 1;
      baselineReadHook.afterRead?.();
      return result;
    },
    writeConfigFile: async (...args: Parameters<typeof actual.writeConfigFile>) => {
      baselineReadHook.writeOptions.push(args[1] as Record<string, unknown> | undefined);
      return await actual.writeConfigFile(...args);
    },
  };
});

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
  return JSON.parse(fsSync.readFileSync(configPath, "utf-8")) as ReturnType<
    typeof readConfigDocument
  >;
}

beforeEach(() => {
  baselineReadHook.afterRead = undefined;
  baselineReadHook.calls = 0;
  baselineReadHook.writeOptions = [];
  setRuntimeConfigSnapshotRefreshHandler(null);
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

  it("says a real conflict is a conflict, in the typed error the caller can act on", async () => {
    // The refusal must survive the fix -- for a caller that really is overtaken
    // it is the truth. What must change is its SHAPE: a typed INVALID_REQUEST
    // over the wire, not a rejected handler promise.
    await withBootedGateway(async ({ configPath }) => {
      baselineReadHook.afterRead = () => {
        fsSync.writeFileSync(
          configPath,
          `${JSON.stringify({ logging: { level: "debug-overtaken" } }, null, 2)}\n`,
          "utf-8",
        );
      };

      const { promise, respond } = callSkillsUpdate({ skillKey: "web-search", enabled: true });
      await expect(promise).resolves.toBeUndefined();

      // The control on this case: the conflict has to have come FROM a
      // conflict. A build whose `skills.update` reads no baseline never fires
      // this hook, and the case then fails rather than agreeing for the wrong
      // reason.
      expect(baselineReadHook.calls).toBeGreaterThanOrEqual(1);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          message: expect.stringMatching(/another process was writing the config/iu),
        }),
      );
      // Nothing was changed, exactly as the message promises. The positive
      // control for this negative is the case above, which writes the same key
      // on the same fixture.
      expect(readConfigDocument(configPath).skills?.entries?.["web-search"]).toBeUndefined();
      expect(readConfigDocument(configPath).logging?.level).toBe("debug-overtaken");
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
