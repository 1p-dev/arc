import { describe, expect, it } from "vitest";
import type { HarnessCaller } from "./caller.js";
import { qualifyHarnessModel } from "./model-id.js";

// A harness's key may name its model as the harness knows it: Codex keeps its own bundled names for the models the
// endpoint lists, so it sends `gpt-6-luna`. The endpoint reads such a name in the harness's pool; any other caller,
// and any qualified id, is taken exactly as sent.

const codex: HarnessCaller = { keyId: "ak_codex", sessionKey: "agent:codex:acp:s", harness: "codex" };
const pools = (harness: string) => (harness === "codex" ? ["openai-codex", "openai"] : []);

describe("a harness's model id at the endpoint", () => {
  it("reads a bare id from a harness's key in its pool's first provider", () => {
    expect(qualifyHarnessModel("gpt-6-luna", codex, undefined, pools)).toBe("openai-codex/gpt-6-luna");
  });

  it("leaves a qualified id as sent, the harness's own included", () => {
    expect(qualifyHarnessModel("openai/gpt-6-luna", codex, undefined, pools)).toBe("openai/gpt-6-luna");
  });

  it("leaves every other caller's bare id as sent, for the endpoint to refuse as it always has", () => {
    expect(qualifyHarnessModel("gpt-6-luna", undefined, undefined, pools)).toBe("gpt-6-luna");
    // A seat held by an agent, not a harness session: no harness, no pool to read it in.
    expect(
      qualifyHarnessModel("gpt-6-luna", { keyId: "ak_seat", sessionKey: "agent:main:main" }, undefined, pools),
    ).toBe("gpt-6-luna");
  });

  it("leaves the id as sent when the harness's pool names no provider, or cannot be read", () => {
    const opencode: HarnessCaller = { ...codex, harness: "opencode" };
    expect(qualifyHarnessModel("some-model", opencode, undefined, pools)).toBe("some-model");
    expect(
      qualifyHarnessModel("gpt-6-luna", codex, undefined, () => {
        throw new Error("table unreadable");
      }),
    ).toBe("gpt-6-luna");
  });
});
