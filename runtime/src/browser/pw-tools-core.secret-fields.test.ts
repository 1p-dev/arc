import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  installPwToolsCoreTestHooks,
  getPwToolsCoreSessionMocks,
  setPwToolsCoreCurrentPage,
} from "./pw-tools-core.test-harness.js";

installPwToolsCoreTestHooks();
let mod: typeof import("./pw-tools-core.secret-fields.js");

describe("secretFieldsViaPlaywright", () => {
  beforeEach(async () => {
    vi.resetModules();
    mod = await import("./pw-tools-core.secret-fields.js");
    setPwToolsCoreCurrentPage({});
  });

  it("asks each ref's element once, and answers null for one that cannot be asked", async () => {
    const answers: Record<string, boolean | Error> = { e1: true, e2: false, e3: new Error("detached") };
    getPwToolsCoreSessionMocks().refLocator.mockImplementation(((_page: unknown, ref: string) => ({
      evaluate: async (_fn: unknown, tokens: string[]) => {
        expect(tokens).toContain("one-time-code");
        const answer = answers[ref];
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      },
    })) as never);

    const result = await mod.secretFieldsViaPlaywright({
      cdpUrl: "http://127.0.0.1:1",
      targetId: "T1",
      refs: ["e1", "e2", "e3", "e1"],
    });

    expect(result).toEqual({ e1: true, e2: false, e3: null });
  });
});
