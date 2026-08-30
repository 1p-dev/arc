/**
 * Plugin-migration chunk 22: the hook REGISTRATION SET and ORDER, pinned
 * before the three installers move into the gateway.
 *
 * Hooks are ordered at boot: `plugin/index.ts` calls the installers in a fixed
 * sequence and each installer registers a fixed set of hook names with fixed
 * options. The gateway runs same-named hooks in registration order, so both
 * the set and the order are contracts. The installers move behind a seam and
 * `plugin/index.ts` keeps calling them from the same lines, so this pin reads
 * the same on both sides of the move.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { installAgentBootstrapHook } from "../../plugin/src/hooks/agent-bootstrap.js";
import { installAssistantImagesHook } from "../../plugin/src/hooks/assistant-images.js";
import { installPromptBuilderHook } from "../../plugin/src/hooks/prompt-builder.js";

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

describe("the install order in plugin/index.ts", () => {
  it("keeps the three installers in their places among the other hook installers", () => {
    const source = readFileSync(join(process.cwd(), "..", "plugin", "index.ts"), "utf8");
    const body = source.slice(source.indexOf("register(api"));
    const expected = [
      "installAgentBootstrapHook(api)",
      "installUnattendedPromiseGuard(api)",
      "installSilentExitReminderHook(api)",
      "installWorkerLedgerHooks(api)",
      "installLlmCaptureHooks(api)",
      "installPassthroughHook(api)",
      "installSessionIndexHooks(api)",
      "installAssistantImagesHook(api)",
      "installPromptBuilderHook(api)",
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
