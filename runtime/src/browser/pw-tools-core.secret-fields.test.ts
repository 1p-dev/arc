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

  it("maps isolated-world ok:false to fail-closed null in secretFieldsViaPlaywright, inspectSecretFieldsViaPlaywright, and interactions without main-world fallback", async () => {
    const createIsoPage = () => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const emit = (event: string, payload?: unknown) => {
        for (const fn of listeners.get(event) ?? []) {
          fn(payload);
        }
      };
      const session = {
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
        },
        send: vi.fn(async (method: string) => {
          if (method === "Runtime.enable") {
            emit("Runtime.executionContextCreated", {
              context: {
                id: 88,
                name: "__arc_secret_tracker__",
                auxData: { frameId: "f-main", isDefault: false, type: "isolated" },
              },
            });
            return {};
          }
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "f-main" }, childFrames: [] } };
          }
          if (method === "Runtime.evaluate") {
            return { result: { value: true } };
          }
          return {};
        }),
        detach: vi.fn(async () => {}),
      };
      return {
        frames: () => [],
        on: vi.fn(),
        context: () => ({ newCDPSession: vi.fn(async () => session) }),
      };
    };

    // 1. secretFieldsViaPlaywright + inspectSecretFieldsViaPlaywright fail closed to null
    // when the isolated-world bridge returns ok:false (elementHandle throws), never calling main-world evaluate.
    setPwToolsCoreCurrentPage(createIsoPage());
    const mainWorldEval = vi.fn(async () => ({ secret: false }));
    getPwToolsCoreSessionMocks().refLocator.mockImplementation((() => ({
      elementHandle: vi.fn(async () => {
        throw new Error("OOPIF / detached");
      }),
      evaluate: mainWorldEval,
    })) as never);

    expect(
      await mod.secretFieldsViaPlaywright({
        cdpUrl: "http://127.0.0.1:1",
        targetId: "T1",
        refs: ["e1"],
      }),
    ).toEqual({ e1: null });

    expect(
      await mod.inspectSecretFieldsViaPlaywright({
        cdpUrl: "http://127.0.0.1:1",
        targetId: "T1",
        refs: ["e1"],
      }),
    ).toEqual({
      isSecret: { e1: null },
      details: { e1: { secret: null } },
    });
    expect(mainWorldEval).not.toHaveBeenCalled();

    // 2. typeViaPlaywright + fillFormViaPlaywright treat isolated ok:false as preMarked=null
    // (fail-closed) and retry marking post-fill rather than skipping it as preMarked=false.
    const interactions = await import("./pw-tools-core.interactions.js");
    setPwToolsCoreCurrentPage(createIsoPage());
    const typeHandleCalls = vi.fn(async () => {
      throw new Error("not ready pre-fill");
    });
    const typeEval = vi.fn(async () => false);
    const fill = vi.fn(async () => {});
    getPwToolsCoreSessionMocks().refLocator.mockImplementation((() => ({
      elementHandle: typeHandleCalls,
      evaluate: typeEval,
      fill,
    })) as never);

    await interactions.typeViaPlaywright({
      cdpUrl: "http://127.0.0.1:1",
      targetId: "T1",
      ref: "e1",
      text: "synthetic-secret",
    });
    expect(fill).toHaveBeenCalledTimes(1);
    expect(typeHandleCalls).toHaveBeenCalledTimes(2);
    expect(typeEval).not.toHaveBeenCalled();

    const formHandleCalls = vi.fn(async () => {
      throw new Error("not ready pre-fill");
    });
    const formFill = vi.fn(async () => {});
    getPwToolsCoreSessionMocks().refLocator.mockImplementation((() => ({
      elementHandle: formHandleCalls,
      evaluate: typeEval,
      fill: formFill,
    })) as never);

    await interactions.fillFormViaPlaywright({
      cdpUrl: "http://127.0.0.1:1",
      targetId: "T1",
      fields: [{ ref: "e2", type: "textbox", value: "synthetic-secret" }],
    });
    expect(formFill).toHaveBeenCalledTimes(1);
    expect(formHandleCalls).toHaveBeenCalledTimes(2);
    expect(typeEval).not.toHaveBeenCalled();
  });
});
