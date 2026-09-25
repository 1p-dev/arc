/**
 * The core tool factories and services are ONE registration per key, however
 * many module graphs register them.
 *
 * Both lists live on a process-wide slot, so a second evaluation of this module
 * shares them; their callers are ordinary modules, so a second evaluation of a
 * caller registers again. They used to be bare pushes: every tool from the
 * second graph was served twice (a name conflict logged on every turn) and
 * every service was started twice. `engram/concepts/problems/plugin-double-evaluation.md`.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoreService, CoreToolFactory } from "./core-registrations.js";

type Registrations = typeof import("./core-registrations.js");

/** One graph's copy of a factory: its own function object, the same tool. */
function factoryFor(name: string): CoreToolFactory {
  return () => ({ name, execute: async (_toolCallId: string, _params: unknown) => undefined });
}

function serviceFor(id: string): CoreService {
  return { id, start: () => undefined };
}

async function twoGraphs(): Promise<[Registrations, Registrations]> {
  const first = await import("./core-registrations.js");
  vi.resetModules();
  const second = await import("./core-registrations.js");
  return [first, second];
}

afterEach(async () => {
  const registrations = await import("./core-registrations.js");
  registrations.clearCoreToolFactoriesForTest();
  registrations.clearCoreServicesForTest();
});

describe("core tool factories and services across two module graphs", () => {
  it("a second graph's copy of a tool is one registration, and the first graph's holds", async () => {
    const [first, second] = await twoGraphs();
    // THE CONTROL: really a second evaluation, sharing one slot.
    expect(second.registerCoreToolFactory).not.toBe(first.registerCoreToolFactory);
    first.clearCoreToolFactoriesForTest();

    const fromFirst = factoryFor("contacts_manage");
    const fromSecond = factoryFor("contacts_manage");
    expect(first.registerCoreToolFactory(fromFirst, "contacts_manage")).toBe(true);
    expect(second.registerCoreToolFactory(fromSecond, "contacts_manage")).toBe(false);

    expect(first.coreToolFactories()).toEqual([fromFirst]);
    expect(second.coreToolFactories()).toEqual([fromFirst]);
  });

  it("a second graph's copy of a service is one registration, so it is started once", async () => {
    const [first, second] = await twoGraphs();
    first.clearCoreServicesForTest();

    const fromFirst = serviceFor("team-orchestration");
    first.registerCoreService(fromFirst);
    second.registerCoreService(serviceFor("team-orchestration"));
    second.registerCoreService(serviceFor("memory-space-provider"));

    expect(first.coreServices()).toEqual([fromFirst, expect.objectContaining({ id: "memory-space-provider" })]);
    expect(second.coreServices()[0]).toBe(fromFirst);
  });

  it("with no key, the same function is one registration and a different one is another", async () => {
    const registrations = await import("./core-registrations.js");
    registrations.clearCoreToolFactoriesForTest();
    const one = factoryFor("needs_ctx");
    const other = factoryFor("needs_ctx");
    expect(registrations.registerCoreToolFactory(one)).toBe(true);
    expect(registrations.registerCoreToolFactory(one)).toBe(false);
    // Nothing says these are the same tool, so neither is dropped.
    expect(registrations.registerCoreToolFactory(other)).toBe(true);
    expect(registrations.coreToolFactories()).toEqual([one, other]);
  });

  it("holds a factory to execute(toolCallId, params) when it compiles", () => {
    // The runner calls every tool as `execute(toolCallId, params)`. A tool that
    // took `(params)` alone compiled behind a factory typed `any`, and in a
    // real run read the call id as its params (the connections tool,
    // 2026-09-21). The directive below fails the type check if the factory's
    // type ever lets that through again; ignoring the arguments, or defaulting
    // them, stays allowed.
    const paramsFirst = () => ({ name: "a2a_connections", execute: async (params: { action: string }) => params });
    // @ts-expect-error -- the call id comes first
    const refused: CoreToolFactory = paramsFirst;
    const allowed: CoreToolFactory[] = [
      () => ({ name: "a2a_connections", execute: async (_id: string, params: { action: string }) => params }),
      () => ({ name: "project_list", execute: async () => undefined }),
      () => ({ name: "agent_delete", execute: async (_id: string, params: { agentId?: string } = {}) => params }),
    ];
    expect([refused, ...allowed]).toHaveLength(4);
  });

  it("clearing the list clears its keys, so a later install is a real one", async () => {
    const registrations = await import("./core-registrations.js");
    registrations.clearCoreToolFactoriesForTest();
    expect(registrations.registerCoreToolFactory(factoryFor("timer"), "timer")).toBe(true);
    registrations.clearCoreToolFactoriesForTest();
    expect(registrations.registerCoreToolFactory(factoryFor("timer"), "timer")).toBe(true);
    expect(registrations.coreToolFactories()).toHaveLength(1);
  });
});
