import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeOperatorScopesForMethod,
  isGatewayMethodClassified,
  resolveRequiredOperatorScopeForMethod,
} from "../../runtime/src/gateway/method-scopes.js";
import { listGatewayMethods } from "../../runtime/src/gateway/server-methods-list.js";

/**
 * U3 pins: the `onboard.status` HANDLER, as distinct from the projection it
 * returns. Written against the plugin registration and carried across to the
 * runtime one unchanged, which is the point of them.
 *
 * The projection's semantics are held by `onboard-status-store-overlay.test.ts`
 * and the U1 pins; the identity capture is held by
 * `onboard-account-profile.test.ts` and `onboard-account-backfill.test.ts`.
 * What none of them holds is the COMPOSITION -- and the composition is the
 * whole reason U3 and this RPC moved together: the handler calls
 * `backfillAccountProfiles` with the status it just read, so the handler could
 * not become a runtime module until the backfill was one too.
 */

const METHOD = "onboard.status";

const status = { hasCredentials: true, providers: [{ provider: "anthropic" }], sources: ["store"] };
let checkThrows: Error | null = null;
let backfillCalls: Array<{ stateDir: string; status: unknown }> = [];

vi.mock("../../runtime/src/agents/auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkOnboardStatus: (stateDir: string) => {
    if (checkThrows) throw checkThrows;
    return { ...status, stateDir };
  },
}));

vi.mock("../../runtime/src/agents/auth-profiles/account-identity.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  backfillAccountProfiles: async (stateDir: string, s: unknown) => {
    backfillCalls.push({ stateDir, status: s });
  },
}));

const { onboardHandlers } = await import("../../runtime/src/gateway/server-methods/onboard.js");

type Responder = (ok: boolean, data?: unknown, err?: unknown) => void;

function invokeWith(respond: Responder, now?: () => number, client?: unknown) {
  const warns: string[] = [];
  const errors: string[] = [];
  if (now) vi.spyOn(Date, "now").mockImplementation(now);
  const context = {
    logGateway: {
      info: () => {},
      warn: (m: string) => warns.push(m),
      error: (m: string) => errors.push(m),
    },
  };
  const handler = onboardHandlers[METHOD];
  expect(handler, `${METHOD} is not a core handler`).toBeDefined();
  return { done: handler!({ respond, context, ...(client !== undefined ? { client } : {}) } as never), warns, errors };
}

beforeEach(() => {
  checkThrows = null;
  backfillCalls = [];
  vi.restoreAllMocks();
});

describe("the onboard.status handler", () => {
  it("responds with the projection", async () => {
    const respond = vi.fn();
    await invokeWith(respond).done;
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ hasCredentials: true }));
  });

  it("runs the identity backfill over the status it just read", async () => {
    // THE COMPOSITION, and the reason this RPC could not move in unit 1: the
    // handler hands the freshly-read status to `backfillAccountProfiles`, which
    // reaches the provider account-fetch surface. Handler and backfill are one
    // unit or neither moves.
    await invokeWith(vi.fn()).done;
    expect(backfillCalls).toHaveLength(1);
    expect(backfillCalls[0]!.status).toMatchObject({ hasCredentials: true });
  });

  it("reads and backfills the SAME state dir", async () => {
    // Not cosmetic. The backfill reads credentials from the canonical auth dir
    // while the projection is scanned from the state dir, and on k8s those are
    // different places; the two arguments agreeing is what keeps a future
    // change from re-splitting them (2026-06-02).
    await invokeWith(vi.fn()).done;
    const seenByProjection = (backfillCalls[0]!.status as { stateDir: string }).stateDir;
    expect(backfillCalls[0]!.stateDir).toBe(seenByProjection);
  });

  it("turns a thrown read into an onboard_status_error response, not a rejection", async () => {
    checkThrows = new Error("providers.db is locked");
    const respond = vi.fn();
    const run = invokeWith(respond);
    await expect(run.done).resolves.toBeUndefined();
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "onboard_status_error",
      message: "providers.db is locked",
    });
    expect(run.errors.join("\n")).toContain("providers.db is locked");
  });

  it("warns only when the read takes longer than 500ms", async () => {
    // The one signal an operator gets that the first-run path has gone slow.
    const fast = invokeWith(vi.fn(), () => 0);
    await fast.done;
    expect(fast.warns).toEqual([]);

    let tick = 0;
    const slow = invokeWith(vi.fn(), () => (tick++ === 0 ? 0 : 900));
    await slow.done;
    expect(slow.warns.join("\n")).toContain("slow: 900ms");
  });

  it("refuses non-owner callers and allows owner, owner-minted app, and internal loopback tool callers", async () => {
    const writeOnlyDevice = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        device: { id: "dev-write-only" },
        client: { id: "player-one-control-ui", mode: "ui" },
      },
    };
    const nonOwnerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false },
      },
    };
    const ownerDevice = {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
        client: { id: "player-one-control-ui", mode: "ui" },
      },
    };
    const ownerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true },
      },
    };
    const loopbackTool = {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
        client: { id: "gateway-client", mode: "backend" },
      },
    };

    for (const caller of [writeOnlyDevice, nonOwnerApp]) {
      const respond = vi.fn();
      await invokeWith(respond, undefined, caller).done;
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          details: { code: "owner_only" },
        }),
      );
    }
    expect(backfillCalls).toHaveLength(0);

    for (const caller of [ownerDevice, ownerApp, loopbackTool]) {
      const respond = vi.fn();
      await invokeWith(respond, undefined, caller).done;
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ hasCredentials: true }));
    }
  });
});

describe("the onboard.status RPC contract", () => {
  it("authorizes exactly as it did as a plugin method: WRITE, denied to a read-only client", () => {
    // A status READ requiring WRITE looks wrong and is not: the handler runs
    // the backfill, which writes profiles. The ratchet is the answer the method
    // gave before the move, not the tidier answer.
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.write"])).toEqual({ allowed: true });
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.admin"])).toEqual({ allowed: true });
  });

  it("is now classified in the resolver and advertised, which the plugin method never was", () => {
    // Both halves, because the advertisement is two files: the source
    // `server-methods-list.ts` that the hello frame reads, and the ADVERTISED
    // array in `server-methods-list.test.ts` that proves it. Unit 2 updated the
    // first and not the second, and the merge caught it -- so U3 pins both.
    // The WRITE answer above is unchanged by this: as a plugin method it came
    // from the AUTHORIZER's default for unclassified names, not the resolver.
    expect(resolveRequiredOperatorScopeForMethod(METHOD)).toBe("operator.write");
    expect(isGatewayMethodClassified(METHOD)).toBe(true);
    expect(listGatewayMethods()).toContain(METHOD);
  });
});
