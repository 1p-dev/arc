import { beforeEach, describe, expect, it, vi } from "vitest";

// providers.pauseInRouter (Use in Arc 03 row 15): the operator's account-window pause only. Another caller (an agent's
// loopback client) is refused before the core runs, and a thrown error answers fixed words, never its own text.

const state = vi.hoisted(() => ({
  operator: true,
  pause: vi.fn(async (_params: unknown): Promise<unknown> => ({ ok: true, profileId: "p", routerPaused: true })),
}));
vi.mock("./agent-config-writer.js", () => ({ isOperatorCaller: () => state.operator }));
vi.mock("../router-panel/account-pause.js", () => ({ setRouterAccountPaused: state.pause }));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: () => {} }));

const { providerAccountUseHandlers } = await import("./providers-account-use.js");

const A1 = "anthropic:via:cliproxy:a1";

async function call(params: Record<string, unknown>) {
  const respond = vi.fn();
  await providerAccountUseHandlers["providers.pauseInRouter"]!({
    params,
    respond,
    client: null,
  } as never);
  return respond.mock.calls[0] as [boolean, unknown, { message?: string } | undefined];
}

describe("providers.pauseInRouter", () => {
  beforeEach(() => {
    state.operator = true;
    state.pause.mockReset();
    state.pause.mockResolvedValue({ ok: true, profileId: A1, routerPaused: true });
  });

  it("refuses a caller that is not the operator, and never reaches the core", async () => {
    state.operator = false;
    const [ok, , error] = await call({ profileId: A1, paused: true });
    expect(ok).toBe(false);
    expect(error?.message).toContain("operator's own action");
    expect(state.pause).not.toHaveBeenCalled();
  });

  it("pauses as the operator", async () => {
    const [ok, payload] = await call({ profileId: A1, paused: true });
    expect(ok).toBe(true);
    expect(payload).toEqual({ ok: true, profileId: A1, routerPaused: true });
    expect(state.pause).toHaveBeenCalledWith({ profileId: A1, paused: true, by: "operator" });
  });

  it("answers fixed words when the core throws, never the error's own text", async () => {
    state.pause.mockRejectedValue(new Error("MARKER-http://user:pass@router.example.test:8317")); // secret-scan-ok: inert fixture marker
    const [ok, , error] = await call({ profileId: A1, paused: true });
    expect(ok).toBe(false);
    expect(error?.message).toBe("The router pause could not be made.");
    expect(JSON.stringify(error)).not.toContain("MARKER");
  });
});
