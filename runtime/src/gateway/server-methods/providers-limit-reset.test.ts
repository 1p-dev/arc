import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";

const mocks = vi.hoisted(() => ({ useLimitReset: vi.fn() }));
vi.mock("../limit-resets/use-limit-reset.js", () => ({ useLimitReset: mocks.useLimitReset }));

const { providerLimitResetHandlers } = await import("./providers-limit-reset.js");

const PARAMS = {
  profileId: "example:sam",
  resetId: "reset_1",
  attemptId: "6b1f0c1e-3a52-4c8e-9d0a-0d8f2f7f1a11",
};
const client = (id: string, scopes = ["operator.admin"]) => ({ connect: { role: "operator", scopes, client: { id } } });

async function call(who: unknown, params: Record<string, unknown> = PARAMS) {
  const respond = vi.fn();
  await providerLimitResetHandlers["providers.useLimitReset"]({ params, respond, client: who } as never);
  return respond.mock.calls[0] as [boolean, unknown, { message?: string; details?: unknown } | undefined];
}

beforeEach(() => {
  mocks.useLimitReset.mockReset();
  mocks.useLimitReset.mockResolvedValue({
    ok: true,
    result: { outcome: "used", cooldownCleared: true, stillBlocked: false },
  });
});

describe("providers.useLimitReset", () => {
  it("needs the admin scope and the owner's own connection", async () => {
    expect(resolveRequiredOperatorScopeForMethod("providers.useLimitReset")).toBe("operator.admin");
    for (const who of [
      null,
      client("gateway-client"),
      client("player-one-control-ui", ["operator.write"]),
      { ...client("player-one-control-ui"), internal: { platformCaller: true } },
      { ...client("player-one-control-ui"), internal: { app: { mintedByOwner: true } } },
    ]) {
      expect((await call(who))[0]).toBe(false);
    }
    expect(mocks.useLimitReset).not.toHaveBeenCalled();
  });

  it("uses the reset with the page's attempt id and answers what came of it", async () => {
    const [ok, result] = await call(client("player-one-control-ui"));
    expect(ok).toBe(true);
    expect(result).toEqual({ outcome: "used", cooldownCleared: true, stillBlocked: false });
    expect(mocks.useLimitReset).toHaveBeenCalledWith({ ...PARAMS, by: "operator" });
  });

  it.each([
    [{ ...PARAMS, attemptId: "again" }],
    [{ ...PARAMS, resetId: "../x" }],
    [{ ...PARAMS, extra: true }],
    [{ profileId: "example:sam" }],
  ])("refuses bad params", async (params) => {
    expect((await call(client("player-one-control-ui"), params))[0]).toBe(false);
    expect(mocks.useLimitReset).not.toHaveBeenCalled();
  });

  it("says why nothing was used", async () => {
    mocks.useLimitReset.mockResolvedValue({ ok: false, error: "too_late", message: "Too late." });
    const [ok, , error] = await call(client("player-one-control-ui"));
    expect(ok).toBe(false);
    expect(error).toMatchObject({ message: "Too late.", details: { code: "too_late" } });
  });
});
