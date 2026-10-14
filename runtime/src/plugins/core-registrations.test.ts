import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const internalHookCalls = vi.hoisted(() => ({ registered: [] as string[] }));
vi.mock("../hooks/internal-hooks.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../hooks/internal-hooks.js")>();
  return {
    ...real,
    registerInternalHook: (event: string, handler: never) => {
      internalHookCalls.registered.push(event);
      real.registerInternalHook(event, handler);
    },
  };
});

import { installAgentBootstrapHook } from "../agents/prompt/bootstrap-hook.js";
import { installPromptBuilderHook } from "../agents/prompt/builder-hook.js";
import { clearInternalHooks, getRegisteredEventKeys } from "../hooks/internal-hooks.js";
import { installAssistantImagesHook } from "../sessions/assistant-images-hooks.js";
import {
  CORE_HOOK_PLUGIN_ID,
  coreLegacyHooks,
  coreTypedHooks,
  installCoreInternalHooks,
  registerCoreHookInstallers,
  registerCoreHookInstallersBefore,
  resetCoreRegistrationsForTests,
} from "./core-registrations.js";
import { getGlobalHookRunner, initializeGlobalHookRunner, resetGlobalHookRunner } from "./hook-runner-global.js";
import { createHookRunner } from "./hooks.js";
import type { PluginRegistry } from "./registry.js";
import type { PluginHookRegistration } from "./types.js";

/**
 * Plugin-migration chunk 22: the three prompt hooks register from core, and
 * the runner appends core registrations AFTER every plugin's typed hooks.
 * platform-tests/unit/hook-order.test.ts pins the per-event order the plugin graph
 * produced when plugin/index.ts installed these; this pins that the runner
 * reads the same order now that they come from core.
 */

function plugin(pluginId: string, hookName: string, priority?: number): PluginHookRegistration {
  return { pluginId, hookName, handler: () => undefined, priority, source: `${pluginId}.ts` } as PluginHookRegistration;
}

/** A registry populated the way plugin/index.ts populates it, in its order, for the events core touches. */
function pluginRegistry(extra: PluginHookRegistration[] = []): PluginRegistry {
  return {
    typedHooks: [
      plugin("unattended-promise-guard", "after_tool_call"),
      plugin("unattended-promise-guard", "before_message_write"),
      plugin("llm-capture", "after_tool_call"),
      plugin("llm-capture", "llm_input"),
      plugin("llm-capture", "llm_output"),
      plugin("dispatcher", "before_message_write"),
      plugin("session-index", "session_start"),
      plugin("session-index", "before_message_write"),
      plugin("session-index", "llm_input"),
      plugin("session-index", "llm_output"),
      ...extra,
    ],
    hooks: [],
    plugins: [],
  } as unknown as PluginRegistry;
}

/** What agents/prompt/register-core-hooks.ts registers at import, in its order. */
const PROMPT_HOOK_INSTALLERS = [installAgentBootstrapHook, installAssistantImagesHook, installPromptBuilderHook];

beforeEach(() => {
  resetCoreRegistrationsForTests();
  clearInternalHooks();
  internalHookCalls.registered = [];
  registerCoreHookInstallers(PROMPT_HOOK_INSTALLERS);
});

afterEach(() => {
  resetCoreRegistrationsForTests();
  resetGlobalHookRunner();
  clearInternalHooks();
});

/** How many times this process asked registerInternalHook for one event. */
function registrationsAsked(event: string): number {
  return internalHookCalls.registered.filter((e) => e === event).length;
}

describe("what core registers", () => {
  it("three typed hooks under the core id, in the installers' order, and one legacy internal hook", () => {
    expect(coreTypedHooks().map((h) => [h.hookName, h.pluginId, h.priority])).toEqual([
      ["llm_output", CORE_HOOK_PLUGIN_ID, undefined],
      ["before_message_write", CORE_HOOK_PLUGIN_ID, undefined],
      ["before_prompt_build", CORE_HOOK_PLUGIN_ID, undefined],
    ]);
    expect(coreLegacyHooks()).toEqual([
      { events: ["agent:bootstrap"], name: "team-orchestration.prompt-config.bootstrap" },
    ]);
  });

  it("builds once per process: a second read is the same registrations", () => {
    expect(coreTypedHooks()).toBe(coreTypedHooks());
  });

  it("registering the same installers again changes nothing; a new one rebuilds on the next read", () => {
    const before = coreTypedHooks();
    registerCoreHookInstallers(PROMPT_HOOK_INSTALLERS);
    expect(coreTypedHooks()).toBe(before);

    const late = (api: { on: (name: string, handler: unknown) => void }) => api.on("agent_end", () => undefined);
    registerCoreHookInstallers([late as never]);
    const after = coreTypedHooks();
    expect(after).not.toBe(before);
    expect(after.map((h) => h.hookName)).toEqual([
      "llm_output",
      "before_message_write",
      "before_prompt_build",
      "agent_end",
    ]);
  });

  it("a legacy hook registered after the runner was initialised is installed at once, under the same gate", () => {
    resetCoreRegistrationsForTests();
    clearInternalHooks();
    installCoreInternalHooks({ hooks: { internal: { enabled: true } } } as never);
    expect(getRegisteredEventKeys()).not.toContain("agent:bootstrap");
    registerCoreHookInstallers(PROMPT_HOOK_INSTALLERS);
    expect(getRegisteredEventKeys()).toContain("agent:bootstrap");
  });
});

describe("the runner's order with core appended after the plugins'", () => {
  const runner = () => createHookRunner(pluginRegistry(), { coreHooks: coreTypedHooks });

  it("before_message_write: guard, dispatcher, session index, then the core manifest stamper", () => {
    expect(runner().getHookOwners("before_message_write")).toEqual([
      "unattended-promise-guard",
      "dispatcher",
      "session-index",
      CORE_HOOK_PLUGIN_ID,
    ]);
  });

  it("llm_output: capture, session index, then the core image saver", () => {
    expect(runner().getHookOwners("llm_output")).toEqual(["llm-capture", "session-index", CORE_HOOK_PLUGIN_ID]);
  });

  it("before_prompt_build: core alone, and the attempt-site gate sees it", () => {
    expect(runner().getHookOwners("before_prompt_build")).toEqual([CORE_HOOK_PLUGIN_ID]);
    expect(runner().hasHooks("before_prompt_build")).toBe(true);
    const empty = createHookRunner(pluginRegistry([]), { coreHooks: coreTypedHooks });
    expect(empty.getHookCount("before_prompt_build")).toBe(1);
  });

  it("events core does not touch keep their owners and counts", () => {
    expect(runner().getHookOwners("after_tool_call")).toEqual(["unattended-promise-guard", "llm-capture"]);
    expect(runner().getHookOwners("llm_input")).toEqual(["llm-capture", "session-index"]);
    expect(runner().getHookOwners("session_start")).toEqual(["session-index"]);
    expect(runner().getHookCount("agent_end")).toBe(0);
  });

  it("priority still wins over position, as it did: a plugin hook at -1 runs after core, one at 1 before everything", () => {
    const withPriorities = createHookRunner(
      pluginRegistry([plugin("late", "before_message_write", -1), plugin("early", "before_message_write", 1)]),
      { coreHooks: coreTypedHooks },
    );
    expect(withPriorities.getHookOwners("before_message_write")).toEqual([
      "early",
      "unattended-promise-guard",
      "dispatcher",
      "session-index",
      CORE_HOOK_PLUGIN_ID,
      "late",
    ]);
  });

  it("a runner without the core option sees only the plugins' hooks (the targeted runners)", () => {
    const bare = createHookRunner(pluginRegistry());
    expect(bare.hasHooks("before_prompt_build")).toBe(false);
    expect(bare.getHookOwners("before_message_write")).toEqual([
      "unattended-promise-guard",
      "dispatcher",
      "session-index",
    ]);
  });
});

describe("the legacy agent:bootstrap internal hook", () => {
  it("registers once, only when the config enables the internal hook system, like the plugin path", () => {
    installCoreInternalHooks({ hooks: { internal: { enabled: false } } } as never);
    expect(getRegisteredEventKeys()).not.toContain("agent:bootstrap");

    installCoreInternalHooks({ hooks: { internal: { enabled: true } } } as never);
    expect(getRegisteredEventKeys()).toContain("agent:bootstrap");

    // A second activation (per-agent registries re-initialise the runner) does not register twice.
    installCoreInternalHooks({ hooks: { internal: { enabled: true } } } as never);
    expect(getRegisteredEventKeys().filter((key) => key === "agent:bootstrap")).toHaveLength(1);
  });

  it("is absent without any config", () => {
    installCoreInternalHooks(undefined);
    expect(getRegisteredEventKeys()).not.toContain("agent:bootstrap");
  });
});

describe("a real boot registers more than once (chunk 23's passes)", () => {
  const enabled = { hooks: { internal: { enabled: true } } } as never;
  const registry = (): PluginRegistry => ({ typedHooks: [], hooks: [], plugins: [] }) as unknown as PluginRegistry;

  it("two activation passes leave one core registration per hook in the runner, and never throw", () => {
    expect(() => {
      initializeGlobalHookRunner(registry(), enabled);
      registerCoreHookInstallers(PROMPT_HOOK_INSTALLERS);
      initializeGlobalHookRunner(registry(), enabled);
      registerCoreHookInstallers(PROMPT_HOOK_INSTALLERS);
    }).not.toThrow();
    const runner = getGlobalHookRunner()!;
    expect(runner.getHookOwners("before_prompt_build")).toEqual([CORE_HOOK_PLUGIN_ID]);
    expect(runner.getHookOwners("llm_output")).toEqual([CORE_HOOK_PLUGIN_ID]);
    expect(runner.getHookOwners("before_message_write")).toEqual([CORE_HOOK_PLUGIN_ID]);
    expect(runner.getHookCount("before_prompt_build")).toBe(1);
  });

  it("two passes leave exactly one agent:bootstrap handler registered: the second pass takes the first's out", () => {
    initializeGlobalHookRunner(registry(), enabled);
    initializeGlobalHookRunner(registry(), enabled);
    // registerInternalHook was asked twice (once per pass) and the first was
    // unregistered before the second went in: the registry holds one.
    expect(registrationsAsked("agent:bootstrap")).toBe(2);
    expect(getRegisteredEventKeys().filter((k) => k === "agent:bootstrap")).toHaveLength(1);
    // Taking the survivor out empties the key: there was exactly one handler.
    resetCoreRegistrationsForTests();
    expect(getRegisteredEventKeys()).toContain("agent:bootstrap");
    clearInternalHooks();
  });

  it("the gateway's sidecar start clears the internal registry; the next pass registers the hook again, once", () => {
    initializeGlobalHookRunner(registry(), enabled);
    expect(getRegisteredEventKeys()).toContain("agent:bootstrap");
    clearInternalHooks();
    expect(getRegisteredEventKeys()).not.toContain("agent:bootstrap");
    initializeGlobalHookRunner(registry(), enabled);
    expect(getRegisteredEventKeys().filter((k) => k === "agent:bootstrap")).toHaveLength(1);
  });
});

/**
 * The passes above re-register the SAME function objects, so an identity check
 * satisfies them, and they stayed green while every turn on a from-source
 * instance built its prompt twice. What they do not model is a second module
 * GRAPH: the plugin loader's jiti evaluates its own copy of
 * `agents/prompt/register-core-hooks.ts`, and the same installers arrive as new
 * functions under the same names. Measured 2026-09-21 on a fresh instance:
 * `registerCoreHookInstallers ... already=false,false,false total=4`, then
 * `before_prompt_build handlers=2 distinctFns=2`.
 */
describe("a second module graph registers the same installers as different functions", () => {
  const TAIL_LINE = "[Hosted chat: a fixture of the reminder]";

  /** One graph's copy of an installer: its own function object, the shared name. */
  function graphCopyOf(name: string, hookName: string, result?: Record<string, unknown>) {
    const install = (api: { on: (event: string, handler: unknown) => void }) => api.on(hookName, async () => result);
    Object.defineProperty(install, "name", { value: name });
    return install as never;
  }

  it("the same-named installer from two function identities leaves ONE before_prompt_build handler", async () => {
    resetCoreRegistrationsForTests();
    const native = graphCopyOf("installPromptBuilderHook", "before_prompt_build", {
      appendTrailingModelContext: TAIL_LINE,
      appendFinalSystemContext: "the role and agent half",
    });
    const jiti = graphCopyOf("installPromptBuilderHook", "before_prompt_build", {
      appendTrailingModelContext: TAIL_LINE,
      appendFinalSystemContext: "the role and agent half",
    });
    // THE CONTROL: two functions, not one. An identity check lets both in.
    expect(native).not.toBe(jiti);

    registerCoreHookInstallers([native]);
    registerCoreHookInstallers([jiti]);

    const runner = createHookRunner(pluginRegistry([]), { coreHooks: coreTypedHooks });
    expect(runner.getHookCount("before_prompt_build")).toBe(1);
    // And the harm itself: the runner CONCATENATES what two handlers return,
    // so two handlers sent the tail line and the final system context twice.
    const built = await runner.runBeforePromptBuild(
      { prompt: "p", messages: [], phase: "context" } as never,
      {} as never,
    );
    expect(built?.appendTrailingModelContext).toBe(TAIL_LINE);
    expect(built?.appendFinalSystemContext).toBe("the role and agent half");
  });

  it("the real trio arriving a second time under its own names adds nothing", () => {
    const before = coreTypedHooks();
    registerCoreHookInstallers(
      PROMPT_HOOK_INSTALLERS.map((install) => graphCopyOf(install.name, "before_prompt_build")),
    );
    expect(coreTypedHooks()).toBe(before);
    expect(coreTypedHooks().filter((hook) => hook.hookName === "before_prompt_build")).toHaveLength(1);
  });

  it("the prepending registrar refuses a second graph's copy the same way", () => {
    resetCoreRegistrationsForTests();
    registerCoreHookInstallersBefore([graphCopyOf("installSessionIndexHooks", "llm_input")]);
    registerCoreHookInstallersBefore([graphCopyOf("installSessionIndexHooks", "llm_input")]);
    expect(coreTypedHooks().filter((hook) => hook.hookName === "llm_input")).toHaveLength(1);
  });

  it("installers with NO name are still told apart, so none is dropped", () => {
    // Keying these on "" would keep the first and silently lose every other
    // one's hooks, which is worse than running them twice. The flip's replay
    // (`gateway/player-one-registrations/install.ts`) passed exactly this shape
    // until it was named.
    resetCoreRegistrationsForTests();
    const installers = [
      (api: { on: (event: string, handler: unknown) => void }) => api.on("llm_input", () => undefined),
      (api: { on: (event: string, handler: unknown) => void }) => api.on("agent_end", () => undefined),
    ];
    expect(installers.map((install) => install.name)).toEqual(["", ""]);
    registerCoreHookInstallers([installers[0] as never]);
    registerCoreHookInstallersBefore([installers[1] as never]);
    expect(coreTypedHooks().map((hook) => hook.hookName)).toEqual(["agent_end", "llm_input"]);
    // The same anonymous function twice is still one: identity holds for these.
    registerCoreHookInstallers([installers[0] as never]);
    expect(coreTypedHooks().map((hook) => hook.hookName)).toEqual(["agent_end", "llm_input"]);
  });
});
