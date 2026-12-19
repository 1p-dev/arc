/**
 * The install's placement stop on a card (D-1217): `routing set_placement_stop` raises a `pool-assign` card
 * (`targetKind: "placement-stop"`) on every turn, the operator's own chat included, and only the operator's Approve
 * writes `auth.placement.stopPercentLeft`. These
 * drive the real path end to end: the tool's own change, raised through the real registry and host, approved,
 * written by the central config writer to a real 1p.json, and read back the way the placer reads it.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePermissionRequestChange, type PermissionRequestChange } from "../../canon/permission-requests.js";
import { loadConfig } from "../../config/config.js";
import { clearConfigCache } from "../../config/io.js";
import { createPermissionRequestHost } from "../../permission-requests/host.js";
import {
  configurePermissionRequests,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} from "../../permission-requests/registry.js";
import { captureEnv } from "../../test-utils/env.js";
import { placementStopPercentLeft } from "../auth-profiles/place-session-account.js";
import { type RoutingPoolToolDeps, runRoutingPoolAction } from "../tools/routing-pools.js";

const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_AGENT_FILES",
];

const SESSION = "agent:main:aa:placement-stop-chat";
/** A teammate's or agent's turn: passed on, so it may only ask. */
const AGENT_TURN = { sessionKey: SESSION, origin: { origin: "operator" as const, passedOn: true } };
/** The operator's own turn in their chat. */
const OPERATOR_TURN = { sessionKey: SESSION, origin: { origin: "operator" as const, passedOn: false } };

type AskAccess = NonNullable<RoutingPoolToolDeps["askAccess"]>;

function askAccessSpy() {
  return vi.fn<AskAccess>(async () => ({
    ok: true,
    message: "Waiting",
    requestId: "req-x",
    question: "q",
    alreadyAsked: false,
  }));
}

describe("set_placement_stop through the card", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let root: string;
  let configPath: string;

  function persisted(): Record<string, any> {
    return JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
  }

  function liveStop(): number | undefined {
    clearConfigCache();
    return placementStopPercentLeft(loadConfig());
  }

  /** The change the tool asks for on a turn (an agent's by default), as it hands it to the card. Writes nothing. */
  async function askedChange(
    stopPercentLeft: number | null,
    turn: typeof AGENT_TURN | typeof OPERATOR_TURN = AGENT_TURN,
  ): Promise<PermissionRequestChange> {
    const before = liveStop();
    const askAccess = askAccessSpy();
    const result = await runRoutingPoolAction(
      "set_placement_stop",
      { stopPercentLeft },
      {
        sessionKey: SESSION,
        agentId: "main",
        operatorDeviceTurn: turn,
        askAccess,
      },
    );
    expect(result).toMatchObject({ status: "pending", requiresConfirmation: true, stopPercentLeft });
    expect(askAccess).toHaveBeenCalledTimes(1);
    // Asking writes nothing, whatever the stop was before.
    expect(liveStop()).toBe(before);
    const asked = askAccess.mock.calls[0]?.[0];
    const normalized = normalizePermissionRequestChange(asked?.change);
    if (!normalized.ok) {
      throw new Error(normalized.reason);
    }
    return normalized.change;
  }

  async function raise(change: PermissionRequestChange): Promise<string> {
    const raised = await raisePermissionRequest({ requesterId: "main", targetId: "main", change, sessionKey: SESSION });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }
    return raised.record.id;
  }

  beforeEach(() => {
    envSnapshot = captureEnv(envKeys);
    for (const key of envKeys) {
      delete process.env[key];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "placement-stop-card-"));
    process.env.HOME = path.join(root, "home");
    process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
    fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
    configPath = path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json");
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          auth: { placement: { strategy: "spread" } },
          agents: { list: [{ id: "main", default: true, workspace: path.join(root, "ws-main") }] },
        },
        null,
        2,
      )}\n`,
    );
    clearConfigCache();
    resetPermissionRequestsForTests();
    configurePermissionRequests(
      createPermissionRequestHost({
        appendSystemEntry: vi.fn(async () => ({ ok: true })),
        deliverSystemSessionInput: vi.fn(async () => ({ ok: true })),
        log: { info: () => {}, warn: () => {}, error: () => {} },
      }),
    );
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    clearConfigCache();
    envSnapshot.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes the stop on Approve, keeps the rest of auth.placement, and the placer reads it back", async () => {
    expect(liveStop()).toBeUndefined();
    const id = await raise(await askedChange(0));
    // Raised, not yet answered: nothing is written.
    expect(persisted().auth.placement).toEqual({ strategy: "spread" });

    const approved = await resolvePermissionRequest({ id, decision: "approve", resolvedBy: "operator" });
    expect(approved.ok).toBe(true);
    expect(persisted().auth.placement).toEqual({ strategy: "spread", stopPercentLeft: 0 });
    expect(liveStop()).toBe(0);
  });

  it("clears the stop back to the default on an approved null", async () => {
    const first = await raise(await askedChange(10));
    expect((await resolvePermissionRequest({ id: first, decision: "approve", resolvedBy: "operator" })).ok).toBe(true);
    expect(liveStop()).toBe(10);

    const second = await raise(await askedChange(null));
    expect((await resolvePermissionRequest({ id: second, decision: "approve", resolvedBy: "operator" })).ok).toBe(true);
    expect(persisted().auth.placement).toEqual({ strategy: "spread" });
    expect(liveStop()).toBeUndefined();
  });

  it("writes nothing when the operator says no", async () => {
    const id = await raise(await askedChange(0));
    expect((await resolvePermissionRequest({ id, decision: "deny", resolvedBy: "operator" })).ok).toBe(true);
    expect(persisted().auth.placement).toEqual({ strategy: "spread" });
    expect(liveStop()).toBeUndefined();
  });

  it("raises the card on the operator's own turn too, and writes nothing until it is approved", async () => {
    // An agent steered inside the operator's chat must not set it with no yes (site_admin and config.* refuse it).
    const id = await raise(await askedChange(0, OPERATOR_TURN));
    expect(persisted().auth.placement).toEqual({ strategy: "spread" });
    expect(liveStop()).toBeUndefined();
    expect((await resolvePermissionRequest({ id, decision: "approve", resolvedBy: "operator" })).ok).toBe(true);
    expect(liveStop()).toBe(0);
  });

  it("refuses a turn that is not the operator's or inside one (a contact's), with no card and no write", async () => {
    const askAccess = askAccessSpy();
    const result = await runRoutingPoolAction(
      "set_placement_stop",
      { stopPercentLeft: 0 },
      {
        sessionKey: SESSION,
        agentId: "main",
        operatorDeviceTurn: { sessionKey: SESSION, origin: { origin: "contact", passedOn: false } },
        askAccess,
      },
    );
    expect(result).toMatchObject({ status: "error", error: "operator_only" });
    expect(askAccess).not.toHaveBeenCalled();
    expect(liveStop()).toBeUndefined();
  });

  it("refuses a stop out of bounds before any card", async () => {
    for (const stopPercentLeft of [51, -1, 2.5, "0"]) {
      const askAccess = askAccessSpy();
      const result = await runRoutingPoolAction(
        "set_placement_stop",
        { stopPercentLeft },
        { sessionKey: SESSION, agentId: "main", operatorDeviceTurn: AGENT_TURN, askAccess },
      );
      expect(result).toMatchObject({ status: "error", error: "invalid_params" });
      expect(askAccess).not.toHaveBeenCalled();
    }
    expect(liveStop()).toBeUndefined();
  });
});
