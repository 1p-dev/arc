import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveCompactionRuntimeTarget } from "./compaction-runtime-target.js";

describe("resolveCompactionRuntimeTarget", () => {
  it("ignores the deprecated compaction model and keeps the active candidate", () => {
    const config = {
      agents: {
        defaults: {
          compaction: {
            model: "openrouter/anthropic/claude-sonnet-4-5",
          },
        },
      },
    } as PlayerOneConfig;

    expect(
      resolveCompactionRuntimeTarget({
        provider: "openai-codex",
        model: "gpt-5.4",
        authProfileId: "openai:p1",
        config,
      }),
    ).toEqual({
      provider: "openai-codex",
      modelId: "gpt-5.4",
      authProfileId: "openai:p1",
    });
  });
});
