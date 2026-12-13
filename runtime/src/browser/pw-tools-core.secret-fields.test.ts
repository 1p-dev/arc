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

  it("inspectSecretFieldsViaPlaywright passes field texts, returns boolean verdicts only, and fails closed on errors", async () => {
    const seen: unknown[] = [];
    getPwToolsCoreSessionMocks().refLocator.mockImplementation(((_page: unknown, ref: string) => ({
      evaluate: async (_fn: unknown, input: unknown) => {
        seen.push({ ref, input });
        if (ref === "e1") {
          return { secret: true, maskName: true };
        }
        if (ref === "e2") {
          return { secret: false };
        }
        if (ref === "e4") {
          return { secret: true, maskName: false };
        }
        throw new Error("detached");
      },
    })) as never);

    const inspected = await mod.inspectSecretFieldsViaPlaywright({
      cdpUrl: "http://127.0.0.1:1",
      targetId: "T1",
      refs: ["e1", "e2", "e3", "e4"],
      texts: {
        e1: { name: "API key: redacted", placeholder: "CLIProxyAPI client key" },
        e4: { name: "Password" },
      },
    });

    expect(inspected).toEqual({
      isSecret: { e1: true, e2: false, e3: null, e4: true },
      details: {
        e1: { secret: true, maskName: true },
        e2: { secret: false },
        e3: { secret: null },
        e4: { secret: true, maskName: false },
      },
    });
    expect(seen[0]).toMatchObject({
      ref: "e1",
      input: {
        name: "API key: redacted",
        placeholder: "CLIProxyAPI client key",
      },
    });
  });
});
