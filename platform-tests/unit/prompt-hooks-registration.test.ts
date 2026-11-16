/**
 * Plugin-migration chunk 22: the hook REGISTRATION SET and ORDER, pinned
 * before the three installers move into the runtime.
 *
 * Hooks are ordered at boot: `plugin/index.ts` calls the installers in a fixed
 * sequence and each installer registers a fixed set of hook names with fixed
 * options. The runtime runs same-named hooks in registration order, so both
 * the set and the order are contracts. Since chunk 22 the three prompt hooks
 * register from core (runtime/src/plugins/core-registrations.ts); each
 * installer's own set stays what it was, and the runner appends the core
 * registrations after the plugin's.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { installAgentBootstrapHook } from "../../runtime/src/agents/prompt/bootstrap-hook.js";
import { installAssistantImagesHook } from "../../runtime/src/sessions/assistant-images-hooks.js";
import { installPromptBuilderHook } from "../../runtime/src/agents/prompt/builder-hook.js";

type Call = { kind: "on" | "registerHook"; name: string; options?: unknown };

function recordingApi(): { api: unknown; calls: Call[] } {
  const calls: Call[] = [];
  const api = {
    config: {},
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    on: (name: string, handler: unknown) => {
      expect(typeof handler).toBe("function");
      calls.push({ kind: "on", name });
    },
    registerHook: (name: string, handler: unknown, options: unknown) => {
      expect(typeof handler).toBe("function");
      calls.push({ kind: "registerHook", name, options });
    },
    registerTool: () => {
      throw new Error("an installer must not register tools");
    },
    registerGatewayMethod: () => {
      throw new Error("an installer must not register gateway methods");
    },
  };
  return { api, calls };
}

describe("each installer's registration set", () => {
  it("agent-bootstrap registers one named agent:bootstrap hook through registerHook", () => {
    const { api, calls } = recordingApi();
    installAgentBootstrapHook(api as never);
    expect(calls).toEqual([
      {
        kind: "registerHook",
        name: "agent:bootstrap",
        options: {
          name: "team-orchestration.prompt-config.bootstrap",
          description: "Filter and inject bootstrap files based on per-agent prompt config",
        },
      },
    ]);
  });

  it("assistant-images registers llm_output then before_message_write, in that order", () => {
    const { api, calls } = recordingApi();
    installAssistantImagesHook(api as never);
    expect(calls).toEqual([
      { kind: "on", name: "llm_output" },
      { kind: "on", name: "before_message_write" },
    ]);
  });

  it("prompt-builder registers exactly one before_prompt_build hook", () => {
    const { api, calls } = recordingApi();
    installPromptBuilderHook(api as never);
    expect(calls).toEqual([{ kind: "on", name: "before_prompt_build" }]);
  });

  it("installing twice registers twice: the installers hold no once-guard of their own", () => {
    // The plugin loader's double evaluation is guarded upstream (register()
    // runs per evaluation); an installer that silently skipped its second
    // call would hide a missing hook. Pin the absence of a guard so a move
    // cannot add one unnoticed.
    const { api, calls } = recordingApi();
    installPromptBuilderHook(api as never);
    installPromptBuilderHook(api as never);
    expect(calls.map((call) => call.name)).toEqual(["before_prompt_build", "before_prompt_build"]);
  });
});

describe("the install order in the flip recorder", () => {
  // The former plugin/index.ts body runs verbatim from install.ts since the
  // flip; the resulting hook ORDER is pinned by install.test.ts against
  // registration-order.json. This pins the source half: each installer called
  // once, in the old order, and the three core-registered hooks not from here.
  it("keeps the flip-registered installers in their places, and does not install the three core-registered hooks", () => {
    const source = readFileSync(
      join(process.cwd(), "..", "runtime", "src", "gateway", "player-one-registrations", "install.ts"),
      "utf8",
    );
    const body = source;
    // The three moved to core (runtime/src/plugins/core-registrations.ts) and
    // are appended after these by the runner; core-registrations.test.ts pins
    // that the per-event order reads as it did when they were installed here.
    for (const gone of ["installAgentBootstrapHook", "installAssistantImagesHook", "installPromptBuilderHook"]) {
      expect(source, `${gone} is not installed from the plugin any more`).not.toContain(gone);
    }
    const expected = [
      "installUnattendedPromiseGuard(api, { hasSessionBelow })",
      "installSilentExitReminderHook(api)",
      "installWorkerLedgerHooks(api)",
      "installLlmCaptureHooks(api)",
      "installPassthroughHook(api)",
      "installSessionIndexHooks(api)",
    ];
    const positions = expected.map((call) => {
      const first = body.indexOf(call);
      expect(first, `${call} is installed`).toBeGreaterThan(-1);
      expect(body.indexOf(call, first + 1), `${call} is installed once`).toBe(-1);
      return first;
    });
    for (let i = 1; i < positions.length; i++) {
      expect(positions[i], `${expected[i]} comes after ${expected[i - 1]}`).toBeGreaterThan(positions[i - 1]);
    }
  });
});
