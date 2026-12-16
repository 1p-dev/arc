import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAuthProfileStore, updateAuthProfileStoreWithLock } from "../../agents/auth-profiles/store.js";
import { machineSignInAccountOf, recordMachineSignIn } from "../../agents/harnesses/machine-sign-in-account.js";
import { ANTIGRAVITY_HARNESS } from "../../canon/harnesses/index.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { ownSignInAccountRefusal } from "../control-plane/own-sign-in-account.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import { ArcHarnessRuntime } from "./runtime.js";
import type { AcpTransport } from "./transport.js";

/**
 * The account's round trip through the real store (plan A-1126-42): the setup tells it signed in, a turn then fails on
 * the sign-in, and the account reads expired, so the next session start on that computer is refused, pointing to
 * Accounts. Nothing runs on the computer but the session's own adapter.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");
const COMPUTER: AcpRuntimeComputer = { name: "studio", nodeId: "node-round-trip", reach: "computer" };
const ID = machineSignInProfileId(COMPUTER.nodeId, GOOGLE_ANTIGRAVITY_PROVIDER);

afterEach(async () => {
  await updateAuthProfileStoreWithLock({
    updater: (store) => {
      delete store.profiles[ID];
      delete store.usageStats?.[ID];
      return true;
    },
  });
});

describe("a Google Antigravity account, told signed in, then a turn failing on the sign-in", () => {
  it("reads expired, and the next start on that computer is refused", async () => {
    await recordMachineSignIn({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: COMPUTER.nodeId,
      computerName: COMPUTER.name,
      now: NOW,
      change: { kind: "told", status: "signed-in", email: "sam@example.com" },
    });
    expect(
      machineSignInAccountOf(loadAuthProfileStore(), { nodeId: COMPUTER.nodeId }, GOOGLE_ANTIGRAVITY_PROVIDER),
    ).toMatchObject({
      status: "signed-in",
      email: "sam@example.com",
    });

    const open = vi.fn(async (_launch: unknown) => {
      throw new Error("Antigravity CLI initialize failed: Authentication required");
    });
    const transport: AcpTransport = { open };
    const runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "antigravity" ? ANTIGRAVITY_HARNESS : undefined),
      computer: {
        transport: () => transport,
        facts: () => ({ connected: true, platform: "linux", displayName: COMPUTER.name, relay: true }),
        publicEndpoints: () => undefined,
      },
      // The live writer, through the real store.
      ownSignIn: {
        now: () => NOW + 1000,
        write: async (params) => await recordMachineSignIn({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, ...params }),
      },
    });
    const handle = await runtime.ensureSession({
      sessionKey: "agent:agy-studio:acp:1",
      agent: "antigravity",
      mode: "persistent",
      computer: COMPUTER,
    });
    await expect(
      (async () => {
        for await (const _event of runtime.runTurn({ handle, text: "hi", mode: "prompt", requestId: "r1" } as never)) {
          // drain
        }
      })(),
    ).rejects.toThrow();

    await vi.waitFor(() =>
      expect(
        machineSignInAccountOf(loadAuthProfileStore(), { nodeId: COMPUTER.nodeId }, GOOGLE_ANTIGRAVITY_PROVIDER),
      ).toMatchObject({
        status: "expired",
        statusAt: NOW + 1000,
        email: "sam@example.com",
      }),
    );
    const account = machineSignInAccountOf(
      loadAuthProfileStore(),
      { nodeId: COMPUTER.nodeId },
      GOOGLE_ANTIGRAVITY_PROVIDER,
    );
    expect(
      ownSignInAccountRefusal({
        harness: "Antigravity CLI",
        facts: {
          profileId: ID,
          accountWords: "Google Antigravity account",
          expiredRefusalPrefix: "the Google sign-in of",
          setupSkill: "antigravity-setup",
          computerName: COMPUTER.name,
          ...(account ? { account: { status: account.status, parked: false, removed: false } } : {}),
        },
        now: NOW + 2000,
      }),
    ).toMatch(
      /the Google sign-in of its Google Antigravity account on studio .* has expired\. Sign in again from that account on Accounts/u,
    );
    for (const [launch] of open.mock.calls) {
      expect(JSON.stringify(launch)).not.toMatch(/"-p"|\/usage/u);
    }
  });
});
