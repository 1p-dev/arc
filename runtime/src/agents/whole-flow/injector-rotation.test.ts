/**
 * The shadow-write rail, end to end, against the wired rotation path
 * (W4 wiring part 1, e358bd39a; fault-injection-spec section 9).
 *
 * This is the proof W5 needed last: a class-O fault set through the overlay
 * module API short-circuits a real rotation dispatch BEFORE any provider
 * request, the rotation moves to the healthy sibling exactly as it would for
 * a genuine account failure -- and the on-disk auth store stays byte-identical
 * throughout, because verdicts carrying injected provenance bench nothing and
 * count nothing. A drill leaves no marks.
 *
 * Runner-path scenarios (scenarios.ts, the `inject` entries) stay
 * expected-fail: `runWithModelFallback` reaches the seam only with wiring
 * part 2. This file drives `runWithAuthProfileRotation` directly, which is the
 * path part 1 wired -- flip conditions are per-path, not global.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import {
  clearAllFaults,
  installAvailabilityFaultHook,
  installDispatchFaultHook,
  setFault,
} from "../../faults/injection-store.js";
import { runWithAuthProfileRotation, type AuthProfileRotationEvent } from "../auth-profile-rotation.js";
import { saveAuthProfileStore, type AuthProfileStore } from "../auth-profiles.js";
import { AUTH_STORE_VERSION } from "../auth-profiles/constants.js";
import { __testing as rescueTesting } from "../auth-profiles/oauth-refresh-rescue.js";
import { resolveAuthStorePath } from "../auth-profiles/paths.js";

const PROVIDER = "player-one-test-harness";
// A sign-in goes only to a provider Arc knows, over its own API (`providers/sign-in-destination.ts`, 22 Nov 2026), so
// the OAuth rescue runs on a known sign-in provider: with the test-harness provider every binding was refused before
// the rescue ran (the 25 Nov 2026 battery, agents-3of3).
const OAUTH_PROVIDER = "anthropic";

function arrangeStore(
  agentDir: string,
  extra?: { thirdProfile?: boolean; operatorDisabled?: Record<string, { setAt: number; note?: string }> },
): void {
  const profiles: Record<string, unknown> = {
    [`${PROVIDER}:a`]: { provider: PROVIDER, type: "api_key", key: "key-of-a" },
    [`${PROVIDER}:b`]: { provider: PROVIDER, type: "api_key", key: "key-of-b" },
  };
  const order = [`${PROVIDER}:a`, `${PROVIDER}:b`];
  if (extra?.thirdProfile) {
    profiles[`${PROVIDER}:c`] = { provider: PROVIDER, type: "api_key", key: "key-of-c" };
    order.push(`${PROVIDER}:c`);
  }
  const store = {
    version: AUTH_STORE_VERSION,
    profiles,
    order: { [PROVIDER]: order },
    ...(extra?.operatorDisabled ? { operatorDisabled: extra.operatorDisabled } : {}),
  } as unknown as AuthProfileStore;
  saveAuthProfileStore(store, agentDir);
}

async function driveRotation(agentDir: string): Promise<{ result: string; keysSeen: string[] }> {
  const keysSeen: string[] = [];
  const result = await runWithAuthProfileRotation<string>({
    model: { id: "alpha", provider: PROVIDER } as never,
    agentDir,
    attempt: async (binding: { apiKey?: string }) => {
      keysSeen.push(binding.apiKey ?? "(none)");
      return "served";
    },
    fallback: {} as never,
  } as never);
  return { result, keysSeen };
}

/**
 * In production the runtime surface installs the hook lazily
 * (ensureFaultRuntimeWired, "instances that never drill pay nothing"). An
 * in-process test IS the drill surface, so it installs the hook itself --
 * setFault alone only stores the record; without the hook the seam consults
 * nothing and the arrangement is vacuous. The contrast test caught exactly
 * that on first run: the faulted account served as if nothing was set.
 */
beforeAll(() => {
  installDispatchFaultHook();
  installAvailabilityFaultHook();
});

afterEach(() => {
  clearAllFaults();
});

describe("injected account fault against the wired rotation path", () => {
  it("short-circuits the faulted account, rotates to the sibling, and writes NOTHING durable", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "injector-rotation-"));
    arrangeStore(agentDir);
    const storePath = resolveAuthStorePath(agentDir);
    const before = fs.readFileSync(storePath);

    // Class O, account-specific reason: "auth" is rotation-worthy, so the
    // synthetic failure must route rotation exactly as a real 401 would.
    setFault({
      entity: { kind: "account", profileId: `${PROVIDER}:a`, provider: PROVIDER },
      state: "auth",
      reason: "shadow-write rail proof (whole-flow suite)",
    });

    const { result, keysSeen } = await driveRotation(agentDir);

    expect(result).toBe("served");
    // The faulted account's attempt never ran: the seam short-circuits BEFORE
    // the provider request. Only the sibling's key ever reached a request.
    expect(keysSeen).toEqual(["key-of-b"]);

    // The rail itself: byte-identical store. No cooldown, no counters, no
    // bench -- the injected verdict routed rotation and persisted nothing.
    const after = fs.readFileSync(storePath);
    expect(before.equals(after)).toBe(true);
  });

  it("contrast: without the fault, the first account serves -- the fault caused the rotation", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "injector-rotation-"));
    arrangeStore(agentDir);

    const { result, keysSeen } = await driveRotation(agentDir);

    expect(result).toBe("served");
    expect(keysSeen).toEqual(["key-of-a"]);
  });
});

/**
 * Class P against the same wired path (#519). The class-O block above proves a
 * fault that is SELECTED and fails at dispatch; these prove a fault that is
 * never selected at all, which is the whole distinction between the classes.
 *
 * They exist because the distinction was not real on a shipped build: the
 * predicate hook was installed and the canon verdict consulted it, but the
 * selection predicate every enforcement consumer calls -- `isProfileInCooldown`
 * -- built its verdict WITHOUT `profileId`, so the seam could never answer for
 * an account. The reporting surface passed it and showed the fault; selection
 * did not and served straight through. A live drill read as
 * "the predicate class does nothing on this build", and it was right.
 */
describe("class P: an injected predicate state removes the account from selection", () => {
  async function driveWithEvents(
    agentDir: string,
  ): Promise<{ result: string; keysSeen: string[]; events: AuthProfileRotationEvent[] }> {
    const keysSeen: string[] = [];
    const events: AuthProfileRotationEvent[] = [];
    const result = await runWithAuthProfileRotation<string>({
      model: { id: "alpha", provider: PROVIDER } as never,
      agentDir,
      attempt: async (binding: { apiKey?: string }) => {
        keysSeen.push(binding.apiKey ?? "(none)");
        return "served";
      },
      onEvent: (event: AuthProfileRotationEvent) => events.push(event),
      fallback: {} as never,
    } as never);
    return { result, keysSeen, events };
  }

  it("is not attempted at all -- the sibling serves and the store stays byte-identical", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "injector-predicate-"));
    arrangeStore(agentDir);
    const storePath = resolveAuthStorePath(agentDir);
    const before = fs.readFileSync(storePath);

    setFault({
      entity: { kind: "account", profileId: `${PROVIDER}:a`, provider: PROVIDER },
      state: "signed_out",
      reason: "class P selection proof (#519)",
    });

    const { result, keysSeen } = await driveWithEvents(agentDir);

    expect(result).toBe("served");
    // The discriminator against class O: `:a` is absent from the attempt list
    // because it was never a candidate, not because its attempt was failed.
    expect(keysSeen).toEqual(["key-of-b"]);
    expect(fs.readFileSync(storePath).equals(before)).toBe(true);
  });

  /**
   * The correction to my own live reading. Arming every account of a provider
   * does NOT stop it serving, and "it still served" is therefore not evidence
   * that the class is inert: with no healthy candidate left, selection falls
   * to a single last-resort PROBE, exactly as it does for a real cooldown on
   * every account. The difference a working class P makes is that the probe is
   * announced. Silence is the inert signature; a probe event is the live one.
   */
  it("with every account faulted, selection falls to one announced probe, not a silent serve", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "injector-predicate-"));
    arrangeStore(agentDir);

    for (const suffix of ["a", "b"]) {
      setFault({
        entity: { kind: "account", profileId: `${PROVIDER}:${suffix}`, provider: PROVIDER },
        state: "unavailable",
        reason: "class P exhaustion proof (#519)",
      });
    }

    const { keysSeen, events } = await driveWithEvents(agentDir);

    expect(events.filter((e) => e.kind === "probe")).toHaveLength(1);
    expect(keysSeen).toHaveLength(1);
  });

  it("contrast: with the fault cleared, the first account serves with no probe", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "injector-predicate-"));
    arrangeStore(agentDir);

    const { keysSeen, events } = await driveWithEvents(agentDir);

    expect(keysSeen).toEqual(["key-of-a"]);
    expect(events.filter((e) => e.kind === "probe")).toHaveLength(0);
  });
});

describe("combination C3: an operator disable outranks a drill inside a real turn", () => {
  it("drilled account short-circuits, disabled sibling is never attempted, the healthy third serves", async () => {
    // The live-proven 13:00:11Z shape: fault on one account, durable operator
    // disable on the next, health on the third. The drill must not attempt
    // its faulted account (class O short-circuit), the walk must not attempt
    // the operator-disabled sibling (durable intent outranks everything,
    // availability arm 1), and the healthy account serves. The mask-reporting
    // half of the coexistence rules is seam-tested by the injector's own
    // suite; this pins the WALK.
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "injector-rotation-"));
    arrangeStore(agentDir, {
      thirdProfile: true,
      operatorDisabled: { [`${PROVIDER}:b`]: { setAt: Date.now(), note: "combination C3" } },
    });
    const storePath = resolveAuthStorePath(agentDir);
    const before = fs.readFileSync(storePath);

    setFault({
      entity: { kind: "account", profileId: `${PROVIDER}:a`, provider: PROVIDER },
      state: "auth",
      reason: "combination C3 drill",
    });

    const { result, keysSeen } = await driveRotation(agentDir);

    expect(result).toBe("served");
    // Neither the drilled account nor the disabled one ever reached a
    // request: only the healthy third's key was seen.
    expect(keysSeen).toEqual(["key-of-c"]);

    // And the drill still wrote nothing durable, with a disable in play.
    const after = fs.readFileSync(storePath);
    expect(before.equals(after)).toBe(true);
  });
});

describe("combination: oauth refresh rescue in the real walk (#498)", () => {
  const WEEK = 7 * 24 * 60 * 60_000;

  afterEach(() => {
    rescueTesting.setRefreshForTest(null);
  });

  /**
   * The composition twin of the seam test ("oauth refresh rescue at the
   * rotation seam"): same two shapes, but through a REAL on-disk store, real
   * selection, real binding resolution and real classification of a
   * provider-shaped 401 -- only the refresh exchange itself is mocked, at the
   * module's own testing seam, because that is the one step that would call a
   * provider. Per the diagnostic-pattern convention: if this fires and the
   * seam test is green, the composition between store, selection and rescue
   * broke; both red means the seam moved.
   */
  function arrangeOAuthStore(agentDir: string): void {
    const store = {
      version: AUTH_STORE_VERSION,
      profiles: {
        // The lie shape: a week of claimed validity, a provider that says 401.
        [`${OAUTH_PROVIDER}:a`]: {
          provider: OAUTH_PROVIDER,
          type: "oauth",
          access: "stale-a",
          refresh: "alive-a",
          expires: Date.now() + WEEK,
        },
        [`${OAUTH_PROVIDER}:b`]: {
          provider: OAUTH_PROVIDER,
          type: "oauth",
          access: "ok-b",
          refresh: "alive-b",
          expires: Date.now() + WEEK,
        },
      },
      order: { [OAUTH_PROVIDER]: [`${OAUTH_PROVIDER}:a`, `${OAUTH_PROVIDER}:b`] },
    } as unknown as AuthProfileStore;
    saveAuthProfileStore(store, agentDir);
  }

  async function driveWith401(agentDir: string) {
    const events: AuthProfileRotationEvent[] = [];
    const bindings: Array<{ profileId?: string; apiKey?: string }> = [];
    const result = await runWithAuthProfileRotation<string>({
      model: { id: "alpha", provider: OAUTH_PROVIDER, api: "anthropic-messages" } as never,
      agentDir,
      attempt: async (binding: { profileId?: string; apiKey?: string }) => {
        bindings.push({ profileId: binding.profileId, apiKey: binding.apiKey });
        if (bindings.length === 1) {
          const err = new Error("401 token expired") as Error & { status?: number };
          err.status = 401;
          throw err;
        }
        return "served";
      },
      fallback: {} as never,
      onEvent: (event: AuthProfileRotationEvent) => events.push(event),
    } as never);
    return { result, events, bindings };
  }

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "lie shape: one rescue, the SAME account serves on the refreshed credential, nothing benches",
    async () => {
      const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "injector-rotation-"));
      arrangeOAuthStore(agentDir);

      rescueTesting.setRefreshForTest((async (params: { profileId?: string }) => {
        // The exchange succeeds: same store shape with a fresh access token.
        const storePath = resolveAuthStorePath(agentDir);
        const fresh = JSON.parse(fs.readFileSync(storePath, "utf8"));
        fresh.profiles[`${OAUTH_PROVIDER}:a`].access = "fresh-a";
        return {
          status: "updated",
          store: fresh,
          credential: fresh.profiles[params.profileId ?? `${OAUTH_PROVIDER}:a`], // secret-scan-ok: a fixture's lookup
        };
      }) as never);

      const { result, events, bindings } = await driveWith401(agentDir);

      expect(result).toBe("served");
      // Rescue, not rotation: the same profile twice -- and the second attempt
      // ran on the REFRESHED credential, which is the flow-level proof the
      // retry resolved against the post-refresh snapshot.
      expect(bindings.map((b) => b.profileId)).toEqual([`${OAUTH_PROVIDER}:a`, `${OAUTH_PROVIDER}:a`]);
      expect(bindings[0]?.apiKey).toBe("stale-a");
      expect(bindings[1]?.apiKey).toBe("fresh-a");
      expect(events).toEqual([{ kind: "refresh_rescue", profileId: `${OAUTH_PROVIDER}:a`, outcome: "refreshed" }]);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "terminal half: a failed refresh benches and rotates, exactly as pre-rescue",
    async () => {
      const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "injector-rotation-"));
      arrangeOAuthStore(agentDir);

      rescueTesting.setRefreshForTest((async () => ({
        status: "exchange_failed",
        diagnostic: { code: "invalid_refresh_token" },
        message: "OAuth refresh returned an invalid response (code invalid_refresh_token)",
      })) as never);

      const { result, events, bindings } = await driveWith401(agentDir);

      expect(result).toBe("served");
      // Rotation: a failed, b served.
      expect(bindings.map((b) => b.profileId)).toEqual([`${OAUTH_PROVIDER}:a`, `${OAUTH_PROVIDER}:b`]);
      // The real composition reports BOTH halves: the failed rescue, then the
      // rotation it earned -- richer than the seam test's mocked wiring, and
      // exactly what "bench and rotate" should tell the operator.
      expect(events[0]).toEqual({
        kind: "refresh_rescue",
        profileId: `${OAUTH_PROVIDER}:a`,
        outcome: "refresh_failed",
      });
      expect(events[1]).toEqual(expect.objectContaining({ from: `${OAUTH_PROVIDER}:a` }));
      expect(events).toHaveLength(2);
    },
  );
});

describe("combination C2: group exhaustion tells its story", () => {
  it("every account disabled: zero attempts, an exhausted event, and the caller's own binding", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "injector-rotation-"));
    arrangeStore(agentDir, {
      operatorDisabled: {
        [`${PROVIDER}:a`]: { setAt: Date.now(), note: "combination C2" },
        [`${PROVIDER}:b`]: { setAt: Date.now(), note: "combination C2" },
      },
    });

    const events: AuthProfileRotationEvent[] = [];
    const bindings: Array<string | undefined> = [];
    const result = await runWithAuthProfileRotation<string>({
      model: { id: "alpha", provider: PROVIDER } as never,
      agentDir,
      attempt: async (binding: { profileId?: string }) => {
        bindings.push(binding.profileId);
        return "served-on-fallback-binding";
      },
      fallback: {} as never,
      onEvent: (event: AuthProfileRotationEvent) => events.push(event),
    } as never);

    // Nothing was ever attempted on an account: durable intent excluded them
    // all before a single provider call. The reported story says so -- an
    // exhausted event with tried=0 -- and the flow falls back to the caller's
    // own binding rather than failing without having asked anything.
    expect(result).toBe("served-on-fallback-binding");
    expect(bindings).toEqual([undefined]);
    const exhausted = events.find((e) => e.kind === "exhausted") as { kind: "exhausted"; tried: number } | undefined;
    expect(exhausted, "exhaustion must be reported, not silent").toBeTruthy();
    expect(exhausted?.tried).toBe(0);
  });
});
