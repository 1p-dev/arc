import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryInboxView } from "../channels/operator/inbox-query.js";
import {
  cancelOperatorRequest,
  claimOperatorRequestAction,
  clearOperatorChannelAdapters,
  dismissOperatorRequest,
  finaliseOperatorRequestAction,
  markOperatorNoticesRead,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { installPassthroughHook } from "./passthrough-hooks.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-12-30T12:00:00.000Z");

describe("passthrough missing-model notice 24-hour cooldown", () => {
  let tmpDir: string;
  let dbPath: string;
  let agentEnd: (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>;

  const fireFailure = async () => {
    await agentEnd(
      { success: false, terminal: true, failureReason: "model_not_found", implicitModel: true },
      { agentId: "passthrough", sessionKey: "agent:passthrough:openai:indexing" },
    );
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "passthrough-hooks-cooldown-"));
    dbPath = path.join(tmpDir, "orchestration.db");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(dbPath);
    setPlayerOneDbPathForTests(":memory:");
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    registerNotificationChannel(
      createWebUiNotificationChannel({
        emitAlert: () => undefined,
        hasConnectedBrowser: () => false,
      }),
    );
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);

    const handlers = new Map<string, (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>>();
    const api = {
      on: (name: string, fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>) => {
        handlers.set(name, fn);
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PlayerOnePluginApi;
    installPassthroughHook(api);
    agentEnd = handlers.get("agent_end")!;
  });

  afterEach(() => {
    vi.useRealTimers();
    stopOperatorDeadlineTimer();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("suppresses repeats for 24 hours after read (across a restart) and raises a new entry once 24 hours pass", async () => {
    await fireFailure();
    const first = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(first).toHaveLength(1);

    markOperatorNoticesRead([first[0].id]);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);

    // Same event right away and after reopening the DB (simulated Arc restart): no new entry.
    await fireFailure();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);

    closeOrchestrationDb();
    setOrchestrationDbPathForTests(dbPath);
    vi.setSystemTime(new Date(T0.getTime() + DAY_MS - 1_000));
    await fireFailure();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);

    // Once 24 hours have passed, the next failure raises a new notice.
    vi.setSystemTime(new Date(T0.getTime() + DAY_MS));
    await fireFailure();
    const afterCooldown = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(afterCooldown).toHaveLength(1);
    expect(afterCooldown[0].id).not.toBe(first[0].id);
  });

  it("starts the 24-hour cooldown on button press or dismiss, but not when Arc withdraws the entry", async () => {
    // Action button press starts cooldown.
    await fireFailure();
    const firstId = queryInboxView({ view: "waiting", recipient: "mine" }).requests[0].id;
    const claim = claimOperatorRequestAction({ requestId: firstId });
    expect(claim.ok).toBe(true);
    if (!claim.ok) {
      throw new Error("expected claim to succeed");
    }
    const { claimToken: lease } = claim.claim;
    await finaliseOperatorRequestAction({ requestId: firstId, claimToken: lease });
    await fireFailure();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);

    // After 24h, a new notice is raised; dismissing it also starts cooldown.
    vi.setSystemTime(new Date(T0.getTime() + DAY_MS));
    await fireFailure();
    const secondId = queryInboxView({ view: "waiting", recipient: "mine" }).requests[0].id;
    await dismissOperatorRequest({ requestId: secondId, via: "in-app", undoWindowMs: 0 });
    await fireFailure();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);

    // After another 24h, withdrawing the notice from Arc does not block a fresh one.
    vi.setSystemTime(new Date(T0.getTime() + 2 * DAY_MS));
    await fireFailure();
    const thirdId = queryInboxView({ view: "waiting", recipient: "mine" }).requests[0].id;
    await cancelOperatorRequest({ requestId: thirdId, reason: "withdrawn_by_arc", notifyReplyTarget: false });
    await fireFailure();
    const fourth = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(fourth).toHaveLength(1);
    expect(fourth[0].id).not.toBe(thirdId);
  });
});
