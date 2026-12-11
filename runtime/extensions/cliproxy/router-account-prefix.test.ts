import { describe, expect, it } from "vitest";
import { stripRouterAccountPrefix, withRouterAccountPrefix } from "./src/router-account-prefix.js";

// Full-integration S5: the one rule every caller of a derived router account uses to name its prefix.

const route = { profileId: "cliproxy:a1", prefix: "a1" };
const model = { id: "claude-opus-5-5" };
type Hook = (payload: unknown, model: { id: string }) => Promise<unknown>;

async function send(options: { onPayload?: unknown }, payload: Record<string, unknown>) {
  const hook = withRouterAccountPrefix(options, route).onPayload as Hook;
  const returned = await hook(payload, model);
  return { payload, returned: returned as Record<string, unknown> | undefined };
}

describe("withRouterAccountPrefix", () => {
  it("names <prefix>/<id> in the payload the call builds", async () => {
    const { payload } = await send({}, { model: "claude-opus-5-5" });
    expect(payload.model).toBe("a1/claude-opus-5-5");
  });

  it("prefixes the payload an outer hook returns in its place (review P3-1)", async () => {
    const replaced = { model: "claude-opus-5-5", replaced: true };
    const { payload, returned } = await send({ onPayload: async () => replaced }, { model: "claude-opus-5-5" });
    expect(returned).toBe(replaced);
    expect(returned?.model).toBe("a1/claude-opus-5-5");
    expect(payload.model).toBe("claude-opus-5-5");
  });

  it("leaves a model an outer hook chose alone, and never prefixes twice", async () => {
    expect(
      (
        await send(
          { onPayload: (b: Record<string, unknown>) => void (b.model = "claude-haiku-5-5") },
          { model: "claude-opus-5-5" },
        )
      ).payload.model,
    ).toBe("claude-haiku-5-5");
    expect((await send({}, { model: "a1/claude-opus-5-5" })).payload.model).toBe("a1/claude-opus-5-5");
  });

  it("keeps the caller's other options", () => {
    const options = withRouterAccountPrefix(
      { apiKey: "k", maxTokens: 5 } as { apiKey: string; maxTokens: number; onPayload?: unknown },
      route,
    ); // secret-scan-ok: fake key
    expect(options.maxTokens).toBe(5);
    expect(typeof options.onPayload).toBe("function");
  });
});

describe("stripRouterAccountPrefix", () => {
  it("reads a router's echo of the prefixed id as the call's own", () => {
    expect(stripRouterAccountPrefix("a1/gpt-6", route)).toBe("gpt-6");
    expect(stripRouterAccountPrefix("gpt-6", route)).toBe("gpt-6");
    expect(stripRouterAccountPrefix("a2/gpt-6", route)).toBe("a2/gpt-6");
  });
});
