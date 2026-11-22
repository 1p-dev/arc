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

// A session on a routing profile (lane W): its key is held to the profile it started on. A bare id is read in the
// session's own served models, and a model of a provider outside the profile is served as the session's own model,
// whatever the harness names, so one session never reaches another profile's models.
describe("a harness's model id at the endpoint, for a session on a routing profile", () => {
  const holdProfile = async (keyId: string) => {
    const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId,
      sessionKey: `agent:robin:acp:${keyId}`,
      harness: "claude",
      access: {
        token: "t",
        endpoints: {},
        models: {
          main: "gpt-6.2-sol",
          provider: "openai-codex",
          profile: "gpt-coding",
          served: [
            { id: "gpt-6.2-sol", provider: "openai-codex", names: {} },
            { id: "z-ai/glm-5", provider: "openrouter", names: {} },
          ],
        },
      },
    });
  };
  const claude = (keyId: string): HarnessCaller => ({
    keyId,
    sessionKey: `agent:robin:acp:${keyId}`,
    harness: "claude",
  });

  it("reads a bare id in the served model of that id's provider, else the session model's", async () => {
    await holdProfile("ak_p1");
    expect(qualifyHarnessModel("z-ai/glm-5", claude("ak_p1"), undefined, pools)).toBe("openrouter/z-ai/glm-5");
    expect(qualifyHarnessModel("gpt-6.2-sol", claude("ak_p1"), undefined, pools)).toBe("openai-codex/gpt-6.2-sol");
    // Claude Code's own release default, which its profile does not name: read in the session's provider.
    expect(qualifyHarnessModel("claude-opus-4-8", claude("ak_p1"), undefined, pools)).toBe(
      "openai-codex/claude-opus-4-8",
    );
  });

  it("serves a model of a provider outside the profile as the session's own model", async () => {
    await holdProfile("ak_p2");
    expect(qualifyHarnessModel("anthropic/claude-opus-5-5", claude("ak_p2"), undefined, pools)).toBe(
      "openai-codex/gpt-6.2-sol",
    );
    expect(qualifyHarnessModel("openrouter/z-ai/glm-5", claude("ak_p2"), undefined, pools)).toBe(
      "openrouter/z-ai/glm-5",
    );
  });

  it("holds nothing for a key with no profile, nor for one the harness does not name", async () => {
    expect(qualifyHarnessModel("anthropic/claude-opus-5-5", claude("ak_unheld"), undefined, pools)).toBe(
      "anthropic/claude-opus-5-5",
    );
  });
});

// Review of lane W (0b5679babc), finding 5: a session bound to a profile is never served another provider of its list
// by naming one, with or without a model of its own to serve in its place; and an id that names its provider is never
// read as another provider's served id of the same spelling.
describe("a harness's model id at the endpoint, held to its routing profile without a session model", () => {
  it("refuses a model of a provider outside the profile when the session has no model of its own", async () => {
    const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId: "ak_nomain",
      sessionKey: "agent:robin:acp:nomain",
      harness: "claude",
      access: {
        token: "t",
        endpoints: {},
        models: { provider: "openai-codex", profile: "gpt-coding", served: [{ id: "gpt-6.2-sol", names: {} }] },
      },
    });
    const caller: HarnessCaller = { keyId: "ak_nomain", sessionKey: "agent:robin:acp:nomain", harness: "claude" };
    expect(() => qualifyHarnessModel("anthropic/claude-opus-5-5", caller, undefined, pools)).toThrow(
      /routing profile "gpt-coding" serves no anthropic model/u,
    );
    expect(qualifyHarnessModel("openai-codex/gpt-6.2-sol", caller, undefined, pools)).toBe("openai-codex/gpt-6.2-sol");
  });

  it("reads an id that names a provider as that provider's, never as another's served id of that spelling", async () => {
    const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId: "ak_spelling",
      sessionKey: "agent:robin:acp:spelling",
      harness: "claude",
      access: {
        token: "t",
        endpoints: {},
        models: {
          main: "anthropic/claude-opus-5-5",
          provider: "openrouter",
          profile: "router",
          served: [{ id: "anthropic/claude-opus-5-5", names: {} }],
        },
      },
    });
    const caller: HarnessCaller = { keyId: "ak_spelling", sessionKey: "agent:robin:acp:spelling", harness: "claude" };
    // Anthropic's own model is not the session's provider: it is served as the session's model, never billed to a row
    // of another provider that happens to share its spelling.
    expect(qualifyHarnessModel("anthropic/claude-opus-5-5", caller, undefined, pools)).toBe(
      "openrouter/anthropic/claude-opus-5-5",
    );
    expect(qualifyHarnessModel("openrouter/anthropic/claude-opus-5-5", caller, undefined, pools)).toBe(
      "openrouter/anthropic/claude-opus-5-5",
    );
  });
});
