/**
 * Move by code between two real instances: alpha prepares a backup and issues
 * a code, beta pastes it, confirms, and pulls every part over the shared
 * instance transfer component, while alpha hears each receipt.
 *
 * Author: lane 6 of the full backup round (`private-repo/1p/plans/backup-restore/`). The
 * two-instance fixture is the A2A harness's (`test/a2a/player-one-instance.ts`) and
 * nothing in it changes here.
 *
 * ## What it proves, between two processes that share nothing
 *
 *  1. Alpha offers Move (it has a public address) and issues a code after the
 *     password is asked again, for a person signed in on that device.
 *  2. The code is refused on alpha itself (`own_code`), before anything is claimed.
 *  3. Beta's paste claims the code, returns the backup's summary, and moves
 *     nothing until `backup.pull.confirm`.
 *  4. After confirming, every part and the prepared-set manifest land in beta's
 *     import staging, and alpha's move status confirms every part.
 *  5. A second paste of the same code on beta is refused `already_claimed`.
 *
 * ## The two test-only switches
 *
 * Both instances are `http://127.0.0.1:<port>`, which the transfer component
 * and the outbound guard refuse outside the A2A two-instance test mode
 * (`a2a/two-instance-test-mode.ts`: the harness provider flag and its own
 * variable). The move reads the same switch, on both instances.
 *
 * The password re-check needs a person signed in on the connection's device,
 * so each instance boots with a seed user and the test signs in through
 * `/api/auth/login` with the device id of the client it then calls with.
 *
 * ## Full boot
 *
 * The backup RPCs are registered by the Player One registrations
 * (`installPlayerOneRegistrations`), which the harness's default minimal boot skips
 * (`gateway/server.impl.ts`, the `!minimalTestGateway` block): booted minimal,
 * every `backup.*` call answers "unknown method". So both instances boot
 * `full`, and the clients connect only once each instance has provisioned its
 * agent (past the restart a first full boot makes) and answers promptly again,
 * as the A2A full-boot journeys do. A failure carries the tail of each child
 * gateway's stderr, so the cause is in the CI log.
 *
 * ## What it does NOT prove
 *
 * A restart in the middle of a part (the component's own restart test and
 * `src/backup/move/backup-move.test.ts` cover resuming by range), the restore
 * after the pull (lane 2's two-instance journey), or an encrypted backup.
 *
 * Written by lane 6 and not run in the lane: the orchestrator runs it in CI.
 */

import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GatewayClient } from "../../src/gateway/client.js";
import { connectGatewayClient } from "../../src/gateway/test-helpers.e2e.js";
import { loadOrCreateDeviceIdentity } from "../../src/infra/device-identity.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../src/utils/message-channel.js";
import { TEST_MODE_ENV, until } from "../a2a/file-transfer-steps.js";
import { waitForResponsiveInstance } from "../a2a/harness-provider.js";
import { type PlayerOneInstance, startPlayerOneInstance, waitForProvisionedAgent } from "../a2a/player-one-instance.js";

const SUITE_TIMEOUT_MS = 20 * 60 * 1000;
const CASE_TIMEOUT_MS = 10 * 60 * 1000;
const SEED_USER = "mover";
const SEED_PASSWORD = "move-e2e-password-1"; // secret-scan-ok: a throwaway password for two test instances

type PersonClient = { client: GatewayClient; rpc: <T>(method: string, params?: Record<string, unknown>) => Promise<T> };

/** A browser-shaped client whose device is signed in as the seed user, so the password re-check can ask. */
async function signedInPerson(instance: PlayerOneInstance): Promise<PersonClient> {
  const deviceIdentity = loadOrCreateDeviceIdentity(path.join(instance.homeDir, "client-mover.json"));
  const login = await fetch(`${instance.httpUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: SEED_USER, password: SEED_PASSWORD, deviceId: deviceIdentity.deviceId }), // secret-scan-ok: the throwaway test password above
  });
  if (login.status !== 200) {
    throw new Error(`sign-in on ${instance.name} answered ${login.status}`);
  }
  const client = await connectGatewayClient({
    url: instance.wsUrl,
    token: instance.gatewayToken, // secret-scan-ok: the harness's own per-instance token
    clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
    clientDisplayName: `${instance.name}-mover`,
    clientVersion: "1.0.0",
    platform: "test",
    mode: GATEWAY_CLIENT_MODES.UI,
    role: "operator",
    deviceIdentity,
    timeoutMs: 20_000,
    timeoutMessage: `timeout connecting the mover's client to "${instance.name}"`,
  });
  return { client, rpc: (method, params = {}) => client.request(method, params) };
}

/** How much of each child gateway's stderr a failure carries. */
const STDERR_TAIL_CHARS = 8_000;

/** Run a step; if it fails, say so with the tail of each child gateway's stderr, where the cause usually is. */
async function withGatewayLogs<T>(instances: Array<PlayerOneInstance | undefined>, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const tails = instances
      .filter((instance): instance is PlayerOneInstance => instance !== undefined)
      .map(
        (instance) => `--- ${instance.name} stderr (tail) ---\n${instance.stderr.join("").slice(-STDERR_TAIL_CHARS)}`,
      );
    throw new Error([error instanceof Error ? error.message : String(error), ...tails].join("\n"), { cause: error });
  }
}

/** An RPC that must fail, answering its error code. */
async function refusedCode(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    // The client's request error carries the runtime's error code as `gatewayCode`.
    const code = (error as { gatewayCode?: unknown }).gatewayCode;
    return typeof code === "string" ? code : String((error as Error).message);
  }
  throw new Error("expected a refusal");
}

describe("move by code between two instances", () => {
  let alpha: PlayerOneInstance;
  let beta: PlayerOneInstance;
  let alphaPerson: PersonClient;
  let betaPerson: PersonClient;
  const reauth = { password: SEED_PASSWORD }; // secret-scan-ok: the throwaway test password above

  beforeAll(async () => {
    const env = ({ httpUrl }: { httpUrl: string }) => ({
      ...TEST_MODE_ENV,
      PLAYER_ONE_TEST_HARNESS_PROVIDER: "1",
      // Each instance's public address is its own loopback URL: what the code carries and the offers name.
      PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl,
      PLAYER_ONE_SEED_USERNAME: SEED_USER,
      PLAYER_ONE_SEED_PASSWORD: SEED_PASSWORD, // secret-scan-ok: the throwaway test password above
    });
    [alpha, beta] = await Promise.all([
      startPlayerOneInstance({ name: "move-alpha", boot: "full", env, startTimeoutMs: SUITE_TIMEOUT_MS }),
      startPlayerOneInstance({ name: "move-beta", boot: "full", env, startTimeoutMs: SUITE_TIMEOUT_MS }),
    ]);
    await withGatewayLogs([alpha, beta], async () => {
      // Past the first full boot's restart and its skills-sync, before any long-lived client connects.
      await Promise.all([waitForProvisionedAgent(alpha), waitForProvisionedAgent(beta)]);
      await Promise.all([waitForResponsiveInstance(alpha), waitForResponsiveInstance(beta)]);
      [alphaPerson, betaPerson] = await Promise.all([signedInPerson(alpha), signedInPerson(beta)]);
    });
  }, SUITE_TIMEOUT_MS);

  afterAll(async () => {
    await Promise.allSettled([alphaPerson?.client.stopAndWait(), betaPerson?.client.stopAndWait()]);
    await Promise.allSettled([alpha?.stop(), beta?.stop()]);
  }, SUITE_TIMEOUT_MS);

  it(
    "pulls a prepared backup part by part, only after the operator confirms",
    async () =>
      await withGatewayLogs([alpha, beta], async () => {
        // Alpha: Move is on offer, and a backup is prepared.
        expect(await alphaPerson.rpc("backup.move.availability")).toMatchObject({ available: true, refusal: null });
        const { exportId } = await alphaPerson.rpc<{ exportId: string }>("backup.export.start", {
          scope: { kind: "global" },
          selection: { skills: "all" },
          flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
          reauth,
        });
        await until({
          what: "alpha's backup to be prepared",
          deadlineMs: CASE_TIMEOUT_MS,
          read: async () => {
            const status = await alphaPerson.rpc<{ phase?: string }>("backup.export.status", { exportId });
            return status.phase === "done" ? status : undefined;
          },
        });

        // The code, after the password is asked again.
        const issued = await alphaPerson.rpc<{ code: string; expiresAt: string }>("backup.move.issue", {
          exportId,
          reauth,
        });
        expect(issued.code.startsWith("player-one-move-1.")).toBe(true);
        expect(
          await refusedCode(alphaPerson.rpc("backup.move.issue", { exportId, reauth: { password: "wrong" } })),
        ).toBe("reauth_failed");

        // Pasted on alpha itself: its own code, refused before anything is claimed.
        expect(await refusedCode(alphaPerson.rpc("backup.pull.start", { code: issued.code, reauth }))).toBe("own_code");
        expect(await alphaPerson.rpc("backup.move.status", { exportId })).toMatchObject({
          state: "waiting",
          claimedBy: null,
        });

        // Beta: the paste claims the code and says what is coming, and nothing moves yet.
        const started = await betaPerson.rpc<{ importId: string; summary: unknown; encrypted: boolean }>(
          "backup.pull.start",
          { code: issued.code, reauth },
        );
        expect(started.encrypted).toBe(false);
        expect(await betaPerson.rpc("backup.pull.status", { importId: started.importId })).toMatchObject({
          state: "awaitingConfirmation",
          parts: [],
        });
        expect(await alphaPerson.rpc("backup.move.status", { exportId })).toMatchObject({
          claimedBy: { label: new URL(beta.httpUrl).host },
          partsConfirmed: 0,
        });

        // A second paste of the same code is somebody else now.
        expect(await refusedCode(betaPerson.rpc("backup.pull.start", { code: issued.code, reauth }))).toBe(
          "already_claimed",
        );

        // Confirmed: every part and the manifest arrive, and alpha hears each receipt.
        expect(await betaPerson.rpc("backup.pull.confirm", { importId: started.importId })).toEqual({
          confirmed: true,
        });
        const pulled = await until({
          what: "beta to finish pulling",
          deadlineMs: CASE_TIMEOUT_MS,
          read: async () => {
            const status = await betaPerson.rpc<{ state: string; parts: Array<{ state: string }> }>(
              "backup.pull.status",
              { importId: started.importId },
            );
            if (status.state === "refused" || status.state === "failed") {
              throw new Error(`the pull stopped: ${JSON.stringify(status)}`);
            }
            return status.state === "pulled" ? status : undefined;
          },
        });
        expect(pulled.parts.length).toBeGreaterThan(0);
        expect(pulled.parts.every((part) => part.state === "received")).toBe(true);
        const moved = await until({
          what: "alpha to confirm every part",
          deadlineMs: CASE_TIMEOUT_MS,
          read: async () => {
            const status = await alphaPerson.rpc<{ state: string; partsConfirmed: number; partsTotal: number | null }>(
              "backup.move.status",
              { exportId },
            );
            return status.state === "done" ? status : undefined;
          },
        });
        expect(moved.partsConfirmed).toBe(moved.partsTotal);
        expect(moved.partsConfirmed).toBe(pulled.parts.length);
      }),
    CASE_TIMEOUT_MS,
  );
});
