/**
 * providers.retarget moves nothing onto Player One Trial (T-1207): its references follow its plan, never a hand-made
 * move. The operator's call naming it as `to` is refused (INVALID_REQUEST) before any plan is made, dry run or apply,
 * while another target still plans. Gateway tests mount no bundled extensions, so the manifest's answer is stood in
 * for here, as in providers.managed-accounts.test.ts. The retarget planner and stores are replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes } from "../protocol/index.js";
import type { GatewayClient } from "./types.js";

const retarget = vi.hoisted(() => ({
  planRetarget: vi.fn(async (_stores: unknown, _move: unknown) => ({ fingerprint: "a".repeat(32), changes: [] })),
  applyRetarget: vi.fn(async (_stores: unknown, _move: unknown) => ({ ok: true, plan: {}, applied: [] })),
  liveRetargetStores: vi.fn(() => ({})),
}));

vi.mock("../../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.js")>()),
  isManagedAccountsProvider: ({ provider }: { provider: string | undefined | null }) =>
    provider?.trim().toLowerCase() === "player-one-trial",
}));
vi.mock("../../agents/providers/retarget/retarget.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/retarget/retarget.js")>()),
  planRetarget: retarget.planRetarget,
  applyRetarget: retarget.applyRetarget,
}));
vi.mock("../../agents/providers/retarget/stores.js", () => ({ liveRetargetStores: retarget.liveRetargetStores }));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));

const { providersRetargetHandlers } = await import("./providers-retarget.js");

const OPERATOR = {
  connect: {
    client: { id: "player-one-control-ui", displayName: "Player One", version: "1", platform: "test", mode: "ui" },
  },
} as GatewayClient;
const MANAGED = /managed for you: its accounts come only from its own service/;

async function call(params: Record<string, unknown>) {
  const respond = vi.fn();
  await providersRetargetHandlers["providers.retarget"]({
    params,
    respond: respond as never,
    context: {} as never,
    client: OPERATOR,
    req: { type: "req", id: "1", method: "providers.retarget" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, Record<string, unknown> | undefined, { code: number; message: string }?];
}

describe("providers.retarget onto a managed provider", () => {
  beforeEach(() => {
    retarget.planRetarget.mockClear();
    retarget.applyRetarget.mockClear();
    retarget.liveRetargetStores.mockClear();
  });

  it("refuses Player One Trial as the target, dry run or apply, before planning anything", async () => {
    for (const params of [
      { from: "1p-provider", to: "player-one-trial" },
      { from: "1p-provider", to: "Player-One-Trial" },
      { from: "1p-provider", to: "player-one-trial", fingerprint: "f".repeat(32) },
    ]) {
      const [ok, , error] = await call(params);
      expect(ok, JSON.stringify(params)).toBe(false);
      expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(error?.message).toMatch(MANAGED);
    }
    expect(retarget.liveRetargetStores).not.toHaveBeenCalled();
    expect(retarget.planRetarget).not.toHaveBeenCalled();
    expect(retarget.applyRetarget).not.toHaveBeenCalled();
  });

  it("still plans a move onto another provider", async () => {
    const [ok, payload, error] = await call({ from: "1p-provider", to: "player-one-provider" });
    expect(error?.message ?? "").not.toMatch(MANAGED);
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ dryRun: true });
    expect(retarget.planRetarget).toHaveBeenCalledWith(expect.anything(), {
      from: "1p-provider",
      to: "player-one-provider",
    });
    expect(retarget.applyRetarget).not.toHaveBeenCalled();
  });
});
