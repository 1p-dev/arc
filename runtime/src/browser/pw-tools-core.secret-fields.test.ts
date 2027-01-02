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

  it("forces post-fill marking with a 1500ms budget when pre-fill check returns null, and skips post-fill for ordinary fields", async () => {
    const interactions = await import("./pw-tools-core.interactions.js");
    setPwToolsCoreCurrentPage({});

    const typeArgs: Array<{ arg: unknown; timeout?: number }> = [];
    let typeCall = 0;
    const typeFill = vi.fn(async () => {});
    getPwToolsCoreSessionMocks().refLocator.mockImplementation((() => ({
      evaluate: vi.fn(async (_fn: unknown, arg: unknown, opts?: { timeout?: number }) => {
        typeCall += 1;
        typeArgs.push({ arg, timeout: opts?.timeout });
        if (typeCall === 1) {
          throw new Error("pre-fill check timed out");
        }
        return true;
      }),
      fill: typeFill,
    })) as never);

    await interactions.typeViaPlaywright({
      cdpUrl: "http://127.0.0.1:1",
      targetId: "T1",
      ref: "e1",
      text: "cobalt-otter-9876-passphrase",
    });
    expect(typeFill).toHaveBeenCalledTimes(1);
    expect(typeArgs).toHaveLength(2);
    expect(typeArgs[0]?.timeout).toBe(500);
    expect(typeArgs[1]?.timeout).toBe(1500);
    expect(typeArgs[1]?.arg).toMatchObject({ pin: true, force: true });

    const formArgs: Array<{ arg: unknown; timeout?: number }> = [];
    let formCall = 0;
    const formFill = vi.fn(async () => {});
    getPwToolsCoreSessionMocks().refLocator.mockImplementation((() => ({
      evaluate: vi.fn(async (_fn: unknown, arg: unknown, opts?: { timeout?: number }) => {
        formCall += 1;
        formArgs.push({ arg, timeout: opts?.timeout });
        if (formCall === 1) {
          throw new Error("pre-fill check timed out");
        }
        return true;
      }),
      fill: formFill,
    })) as never);

    await interactions.fillFormViaPlaywright({
      cdpUrl: "http://127.0.0.1:1",
      targetId: "T1",
      fields: [{ ref: "e2", type: "textbox", value: "cobalt-otter-9876-passphrase" }],
    });
    expect(formFill).toHaveBeenCalledTimes(1);
    expect(formArgs).toHaveLength(2);
    expect(formArgs[0]?.timeout).toBe(500);
    expect(formArgs[1]?.timeout).toBe(1500);
    expect(formArgs[1]?.arg).toMatchObject({ pin: true, force: true });

    const ordinaryEval = vi.fn(async () => false);
    const ordinaryFill = vi.fn(async () => {});
    getPwToolsCoreSessionMocks().refLocator.mockImplementation((() => ({
      evaluate: ordinaryEval,
      fill: ordinaryFill,
    })) as never);

    await interactions.typeViaPlaywright({
      cdpUrl: "http://127.0.0.1:1",
      targetId: "T1",
      ref: "e3",
      text: "ordinary-greeting",
    });
    expect(ordinaryFill).toHaveBeenCalledTimes(1);
    expect(ordinaryEval).toHaveBeenCalledTimes(1);

    // Isolated-world path: pre-fill ok:false drives post-fill with force:true, pin:true, and 1500ms budget
    // for both typeViaPlaywright and fillFormViaPlaywright without falling back to main-world evaluate.
    const armExprs: string[] = [];
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const isoSession = {
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Runtime.enable") {
          for (const fn of listeners.get("Runtime.executionContextCreated") ?? []) {
            fn({
              context: {
                id: 91,
                name: "__arc_secret_tracker__",
                auxData: { frameId: "f-main", isDefault: false, type: "isolated" },
              },
            });
          }
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = typeof params?.expression === "string" ? params.expression : "";
          if (expr.includes("addEventListener")) {
            armExprs.push(expr);
            return { result: { value: true } };
          }
          return { result: { value: { fired: true, value: true } } };
        }
        return {};
      }),
      detach: vi.fn(async () => {}),
    };
    const isoPage = {
      frames: () => [],
      on: vi.fn(),
      context: () => ({ newCDPSession: vi.fn(async () => isoSession) }),
    };
    setPwToolsCoreCurrentPage(isoPage);

    const handleTimeouts: Array<number | undefined> = [];
    let handleCalls = 0;
    const isoMainEval = vi.fn(async () => false);
    const isoFill = vi.fn(async () => {});
    getPwToolsCoreSessionMocks().refLocator.mockImplementation((() => ({
      elementHandle: vi.fn(async (opts?: { timeout?: number }) => {
        handleCalls += 1;
        handleTimeouts.push(opts?.timeout);
        if (handleCalls % 2 === 1) {
          throw new Error("pre-fill timed out");
        }
        return { dispatchEvent: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
      }),
      evaluate: isoMainEval,
      fill: isoFill,
    })) as never);

    await interactions.typeViaPlaywright({
      cdpUrl: "http://127.0.0.1:1",
      targetId: "T1",
      ref: "e4",
      text: "cobalt-otter-9876-passphrase",
    });
    await interactions.fillFormViaPlaywright({
      cdpUrl: "http://127.0.0.1:1",
      targetId: "T1",
      fields: [{ ref: "e5", type: "textbox", value: "cobalt-otter-9876-passphrase" }],
    });

    expect(isoFill).toHaveBeenCalledTimes(2);
    expect(isoMainEval).not.toHaveBeenCalled();
    expect(handleTimeouts).toEqual([500, 1500, 500, 1500]);
    expect(armExprs).toHaveLength(4);
    expect(armExprs[1]).toContain('"pin":true');
    expect(armExprs[1]).toContain('"force":true');
    expect(armExprs[3]).toContain('"pin":true');
    expect(armExprs[3]).toContain('"force":true');
  });
});
