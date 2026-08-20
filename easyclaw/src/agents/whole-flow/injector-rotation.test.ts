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
import { runWithAuthProfileRotation } from "../auth-profile-rotation.js";
import { saveAuthProfileStore, type AuthProfileStore } from "../auth-profiles.js";
import { AUTH_STORE_VERSION } from "../auth-profiles/constants.js";
import { resolveAuthStorePath } from "../auth-profiles/paths.js";
import { clearAllFaults, installDispatchFaultHook, setFault } from "../../faults/injection-store.js";

const PROVIDER = "easy-test-harness";

function arrangeStore(agentDir: string): void {
  const store = {
    version: AUTH_STORE_VERSION,
    profiles: {
      [`${PROVIDER}:a`]: { provider: PROVIDER, type: "api_key", key: "key-of-a" },
      [`${PROVIDER}:b`]: { provider: PROVIDER, type: "api_key", key: "key-of-b" },
    },
    order: { [PROVIDER]: [`${PROVIDER}:a`, `${PROVIDER}:b`] },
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
 * In production the gateway surface installs the hook lazily
 * (ensureFaultRuntimeWired, "instances that never drill pay nothing"). An
 * in-process test IS the drill surface, so it installs the hook itself --
 * setFault alone only stores the record; without the hook the seam consults
 * nothing and the arrangement is vacuous. The contrast test caught exactly
 * that on first run: the faulted account served as if nothing was set.
 */
beforeAll(() => {
  installDispatchFaultHook();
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
