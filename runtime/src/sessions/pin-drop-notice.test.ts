import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { applyModelOverrideToSessionEntry } from "./model-overrides.js";
import {
  buildPoolFenceFallback,
  buildUnlistedAccountFallback,
  clearPoolFenceFallback,
  clearUnlistedAccountFallback,
  recordPoolFenceFallback,
} from "./pin-drop-notice.js";
import { buildRepinNoticePayload, pendingPoolFenceNotice } from "./repin-notice-delivery.js";

const PINNED = { provider: "openai", model: "gpt-5" };
const ROUTE = { provider: "anthropic", model: "claude-sonnet-4-6" };

function entry(patch: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "s", updatedAt: 1, providerOverride: "openai", modelOverride: "gpt-5", ...patch };
}

describe("pool fence notice", () => {
  it("words the reason with the canon's sentence and the pool's display name", () => {
    expect(buildPoolFenceFallback({ pinned: PINNED, route: ROUTE, poolName: "Pool #2" })).toEqual({
      active: true,
      pinnedModel: "openai/gpt-5",
      fallbackModel: "anthropic/claude-sonnet-4-6",
      reason: "No account for openai/gpt-5 is in Pool #2.",
      poolFence: true,
    });
  });

  it("is carried by one channel or API reply per pinned model, route model and reason", async () => {
    const row = entry();
    await recordPoolFenceFallback({
      entry: row,
      fallback: buildPoolFenceFallback({ pinned: PINNED, route: ROUTE, poolName: "Pool #2" }),
    });
    const first = buildRepinNoticePayload({ entry: row });
    expect(first?.text).toBe(
      "Switched from openai/gpt-5 to anthropic/claude-sonnet-4-6 for this turn: No account for openai/gpt-5 is in Pool #2.",
    );
    // Not marked shown until the reply carrying it was sent.
    expect(pendingPoolFenceNotice(row)).toBeDefined();
    await first?.onDelivered();
    expect(pendingPoolFenceNotice(row)).toBeUndefined();

    // The next fenced turn on the same models and reason: nothing more.
    await recordPoolFenceFallback({
      entry: row,
      fallback: buildPoolFenceFallback({ pinned: PINNED, route: ROUTE, poolName: "Pool #2" }),
    });
    expect(buildRepinNoticePayload({ entry: row })).toBeUndefined();

    // The route model changes: carried again.
    await recordPoolFenceFallback({
      entry: row,
      fallback: buildPoolFenceFallback({
        pinned: PINNED,
        route: { provider: "anthropic", model: "claude-opus-5-5" },
        poolName: "Pool #2",
      }),
    });
    expect(buildRepinNoticePayload({ entry: row })?.text).toBe(
      "Switched from openai/gpt-5 to anthropic/claude-opus-5-5 for this turn: No account for openai/gpt-5 is in Pool #2.",
    );
  });

  it("puts a pending repin line first and marks both shown with one delivery", async () => {
    const row = entry({
      repinNotice: {
        oldModel: "t-route/probe",
        newModel: "openai/gpt-5",
        reason: "No account for probe is in Default Pool.",
        at: 10,
      },
    });
    await recordPoolFenceFallback({
      entry: row,
      fallback: buildPoolFenceFallback({ pinned: PINNED, route: ROUTE, poolName: "Default Pool" }),
    });
    const payload = buildRepinNoticePayload({ entry: row });
    expect(payload?.text.split("\n")).toEqual([
      "Switched from t-route/probe to openai/gpt-5: No account for probe is in Default Pool.",
      "Switched from openai/gpt-5 to anthropic/claude-sonnet-4-6 for this turn: No account for openai/gpt-5 is in Default Pool.",
    ]);
    await payload?.onDelivered();
    expect(row.repinNoticeSentAt).toBe(10);
    expect(buildRepinNoticePayload({ entry: row })).toBeUndefined();
  });

  it("clears only its own record, and never the stored pin", async () => {
    const cooling = entry({
      temporaryFallback: {
        active: true,
        pinnedModel: "openai/gpt-5",
        fallbackModel: "x/y",
        reason: "cooldown_account",
      },
    });
    await clearPoolFenceFallback({ entry: cooling });
    expect(cooling.temporaryFallback?.reason).toBe("cooldown_account");
    expect(pendingPoolFenceNotice(cooling)).toBeUndefined();

    const fenced = entry();
    await recordPoolFenceFallback({
      entry: fenced,
      fallback: buildPoolFenceFallback({ pinned: PINNED, route: ROUTE, poolName: "Pool #2" }),
    });
    await clearPoolFenceFallback({ entry: fenced });
    expect(fenced.temporaryFallback).toBeUndefined();
    expect(fenced.modelOverride).toBe("gpt-5");
  });

  async function fenceAndDeliver(row: SessionEntry): Promise<void> {
    await recordPoolFenceFallback({
      entry: row,
      fallback: buildPoolFenceFallback({ pinned: PINNED, route: ROUTE, poolName: "Pool #2" }),
    });
    const payload = buildRepinNoticePayload({ entry: row });
    expect(payload?.text).toContain("No account for openai/gpt-5 is in Pool #2.");
    await payload?.onDelivered();
    expect(buildRepinNoticePayload({ entry: row })).toBeUndefined();
  }

  it("names no switch of model when only the account was picked, and is cleared apart from a pool's", async () => {
    const row = entry({ providerOverride: undefined, modelOverride: undefined });
    await recordPoolFenceFallback({ entry: row, fallback: buildUnlistedAccountFallback({ route: ROUTE }) });
    expect(buildRepinNoticePayload({ entry: row })?.text).toBe(
      "The router doesn't list the account picked for this chat right now, so another account answers while one can. The pick is kept.",
    );
    await clearUnlistedAccountFallback({ entry: row });
    expect(row.temporaryFallback).toBeUndefined();

    const fenced = buildPoolFenceFallback({ pinned: PINNED, route: ROUTE, poolName: "Pool #2" });
    await recordPoolFenceFallback({ entry: row, fallback: fenced });
    await clearUnlistedAccountFallback({ entry: row });
    expect(row.temporaryFallback).toEqual(fenced);
  });

  it("tells a second fence on the same models again after the pin has served in between", async () => {
    const row = entry();
    await fenceAndDeliver(row);
    await clearPoolFenceFallback({ entry: row });
    expect(row.poolFenceNoticeSentKey).toBeUndefined();
    await fenceAndDeliver(row);
  });

  it("tells a fence again after the operator moved off the pin and back to it", async () => {
    const row = entry();
    await fenceAndDeliver(row);
    applyModelOverrideToSessionEntry({ entry: row, selection: { provider: "anthropic", model: "claude-opus-5-5" } });
    applyModelOverrideToSessionEntry({ entry: row, selection: { provider: "openai", model: "gpt-5" } });
    expect(row.poolFenceNoticeSentKey).toBeUndefined();
    await fenceAndDeliver(row);
  });
});
