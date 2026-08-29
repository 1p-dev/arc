import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeOperatorScopesForMethod,
  isGatewayMethodClassified,
  resolveRequiredOperatorScopeForMethod,
} from "../../easyclaw/src/gateway/method-scopes.js";
import { listGatewayMethods } from "../../easyclaw/src/gateway/server-methods-list.js";

/**
 * U3 pins: the `onboard.status` HANDLER, as distinct from the projection it
 * returns. Against the plugin registration, green where it sits.
 *
 * The projection's semantics are held by `onboard-status-store-overlay.test.ts`
 * and the U1 pins; the identity capture is held by
 * `onboard-account-profile.test.ts` and `onboard-account-backfill.test.ts`.
 * What none of them holds is the COMPOSITION -- and the composition is the
 * whole reason U3 and this RPC move together: the handler calls
 * `backfillAccountProfiles` with the status it just read, so the handler cannot
 * become a gateway module until the backfill is one too.
 *
 * The rest is the shape a client sees: a thrown error becomes an
 * `onboard_status_error` response rather than a rejected promise, and the
 * >500ms warning is the only signal an operator gets that a status read has
 * gone slow (it is on the first-run path, so a slow one is a blank screen).
 */

const METHOD = "onboard.status";

const status = { hasCredentials: true, providers: [{ provider: "anthropic" }], sources: ["store"] };
let checkThrows: Error | null = null;
let backfillCalls: Array<{ stateDir: string; status: unknown }> = [];
let now = 0;

vi.mock("easy/plugin-sdk/easy-onboard-status", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkOnboardStatus: (stateDir: string) => {
    if (checkThrows) throw checkThrows;
    return { ...status, stateDir };
  },
}));

vi.mock("../../plugin/src/onboard-auth.js", () => ({
  backfillAccountProfiles: async (stateDir: string, s: unknown) => {
    backfillCalls.push({ stateDir, status: s });
  },
  handleOnboardOAuthStart: vi.fn(),
  handleOnboardOAuthCallback: vi.fn(),
  handleOnboardAuthRemove: vi.fn(),
  handleOnboardOAuthRefresh: vi.fn(),
}));

const { registerOnboardRpcs } = await import("../../plugin/src/rpc/onboard.js");

type Responder = (ok: boolean, data?: unknown, err?: unknown) => void;

function registerAndGet(): {
  invoke: (respond: Responder) => Promise<void>;
  warns: string[];
  errors: string[];
} {
  const handlers = new Map<string, (args: { respond: Responder }) => Promise<void>>();
  const warns: string[] = [];
  const errors: string[] = [];
  const api = {
    registerGatewayMethod: (name: string, fn: (args: { respond: Responder }) => Promise<void>) =>
      handlers.set(name, fn),
    logger: {
      info: () => {},
      warn: (m: string) => warns.push(m),
      error: (m: string) => errors.push(m),
    },
  };
  registerOnboardRpcs(api as never, "/state");
  const handler = handlers.get(METHOD);
  expect(handler, `${METHOD} was not registered`).toBeDefined();
  return { invoke: (respond) => handler!({ respond }), warns, errors };
}

beforeEach(() => {
  checkThrows = null;
  backfillCalls = [];
  now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

describe("the onboard.status handler", () => {
  it("responds with the projection", async () => {
    const { invoke } = registerAndGet();
    const respond = vi.fn();
    await invoke(respond);
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ hasCredentials: true }));
  });

  it("runs the identity backfill over the status it just read", async () => {
    // THE COMPOSITION, and the reason this RPC could not move in unit 1: the
    // handler hands the freshly-read status to `backfillAccountProfiles`, which
    // reaches the provider account-fetch surface. Handler and backfill are one
    // unit or neither moves.
    const { invoke } = registerAndGet();
    await invoke(vi.fn());
    expect(backfillCalls).toHaveLength(1);
    expect(backfillCalls[0]!.stateDir).toBe("/state");
    expect(backfillCalls[0]!.status).toMatchObject({ hasCredentials: true });
  });

  it("turns a thrown read into an onboard_status_error response, not a rejection", async () => {
    checkThrows = new Error("providers.db is locked");
    const { invoke, errors } = registerAndGet();
    const respond = vi.fn();
    await expect(invoke(respond)).resolves.toBeUndefined();
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "onboard_status_error",
      message: "providers.db is locked",
    });
    expect(errors.join("\n")).toContain("providers.db is locked");
  });

  it("warns only when the read takes longer than 500ms", async () => {
    // The one signal an operator gets that the first-run path has gone slow.
    const fast = registerAndGet();
    now = 0;
    await fast.invoke(vi.fn());
    expect(fast.warns).toEqual([]);

    const slow = registerAndGet();
    let tick = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (tick++ === 0 ? 0 : 900));
    await slow.invoke(vi.fn());
    expect(slow.warns.join("\n")).toContain("slow: 900ms");
  });
});

describe("the onboard.status RPC contract", () => {
  it("authorizes exactly as it does today: WRITE, denied to a read-only client", () => {
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.write"])).toEqual({ allowed: true });
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.admin"])).toEqual({ allowed: true });
  });

  it("is UNclassified and UNadvertised today, which is what the cutover flips", () => {
    // Both halves, because the advertisement is two files: the source
    // `server-methods-list.ts` that the hello frame reads, and the ADVERTISED
    // array in `server-methods-list.test.ts` that proves it. Unit 2 updated the
    // first and not the second, and the merge caught it -- so U3 pins both.
    expect(resolveRequiredOperatorScopeForMethod(METHOD)).toBeUndefined();
    expect(isGatewayMethodClassified(METHOD)).toBe(false);
    expect(listGatewayMethods()).not.toContain(METHOD);
  });
});
