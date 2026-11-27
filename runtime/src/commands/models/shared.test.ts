import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";

const mocks = vi.hoisted(() => ({
  readConfigFileSnapshot: vi.fn(),
  writeConfigFile: vi.fn(),
}));

vi.mock("../../config/config.js", () => ({
  readConfigFileSnapshot: (...args: unknown[]) => mocks.readConfigFileSnapshot(...args),
  writeConfigFile: (...args: unknown[]) => mocks.writeConfigFile(...args),
}));

vi.mock("../../config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/mutate.js")>();
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) => {
      const snapshot = (await mocks.readConfigFileSnapshot()) as { valid?: boolean; config?: PlayerOneConfig };
      const fresh = structuredClone(snapshot?.config ?? {}) as Record<string, unknown>;
      const result = await mutator(fresh);
      if (result === actual.SKIP_WRITE) {
        return result;
      }
      await mocks.writeConfigFile(fresh);
      return result;
    },
  };
});

import { realCatalogue } from "../../../test/helpers/models.js";
import { curatedBareModelCandidates } from "../../catalog/curated-models.js";
import { loadValidConfigOrThrow, resolveModelTarget, updateConfig } from "./shared.js";

describe("models/shared", () => {
  beforeEach(() => {
    mocks.readConfigFileSnapshot.mockClear();
    mocks.writeConfigFile.mockClear();
  });

  it("returns config when snapshot is valid", async () => {
    const cfg = { providers: {} } as unknown as PlayerOneConfig;
    mocks.readConfigFileSnapshot.mockResolvedValue({
      valid: true,
      config: cfg,
    });

    await expect(loadValidConfigOrThrow()).resolves.toBe(cfg);
  });

  it("throws formatted issues when snapshot is invalid", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      valid: false,
      path: "/tmp/1p.json",
      issues: [{ path: "providers.openai.apiKey", message: "Required" }],
    });

    await expect(loadValidConfigOrThrow()).rejects.toThrowError(
      "Invalid config at /tmp/1p.json\n- providers.openai.apiKey: Required",
    );
  });

  it("updateConfig writes mutated config", async () => {
    const cfg = { update: { channel: "stable" } } as unknown as PlayerOneConfig;
    mocks.readConfigFileSnapshot.mockResolvedValue({
      valid: true,
      config: cfg,
    });
    mocks.writeConfigFile.mockResolvedValue(undefined);

    await updateConfig((current) => ({
      ...current,
      update: { channel: "beta" },
    }));

    expect(mocks.writeConfigFile).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { channel: "beta" },
      }),
    );
  });

  it("resolves a bare model the catalogue names once, and refuses one it names several times, listing each", () => {
    // Found by role: how many catalogue models answer to the bare id.
    const cfg = {} as PlayerOneConfig;
    const unique = realCatalogue.where(
      "a row whose bare id names exactly one catalogue model",
      (row) => !row.id.includes("/") && curatedBareModelCandidates(row.id).length === 1,
    );
    expect(resolveModelTarget({ raw: unique.id, cfg })).toEqual({ provider: unique.provider, model: unique.id });
    const shared = realCatalogue.where(
      "a row whose bare id several catalogue providers answer to",
      (row) => !row.id.includes("/") && new Set(curatedBareModelCandidates(row.id).map((c) => c.provider)).size > 1,
    );
    const refs = curatedBareModelCandidates(shared.id).map((c) => `${c.provider}/${c.id}`);
    expect(() => resolveModelTarget({ raw: shared.id, cfg })).toThrowError(
      `model "${shared.id}" names more than one model here; use one of: ${refs.join(", ")}`,
    );
    expect(() => resolveModelTarget({ raw: "no-such-model-anywhere", cfg })).toThrowError(
      'model "no-such-model-anywhere" names no model in the catalogue or the configured models; write it as provider/no-such-model-anywhere',
    );
  });
});
