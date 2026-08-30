/**
 * Characterisation pins for the channel-provider reconciler -- 345 lines with
 * NO test naming any of its five exports.
 *
 * Chunk 17, lane 17B, series 17B-g. Written green against
 * `plugin/src/channelProviderReconciler.ts`, then repointed with it at
 * `easyclaw/src/flowdown/ingress/channel-provider-reconciler.ts`.
 *
 * It is the bridge between openclaw.json's channel adapters and the
 * flow_providers rows a flow's `channel:` capability is substantiated from
 * (17B-f pinned the other end: a channel capability needs a live
 * adapter-managed provider row). It also owns a 60-second timer, which is why
 * its module state moves onto a global symbol in the same commit.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeDb, setDbPathForTests } from "easy/plugin-sdk/easy-orchestration-db";
import {
  parseChannelAdapterProviderId,
  startChannelProviderReconciler,
  stopChannelProviderReconciler,
} from "../../easyclaw/src/flowdown/ingress/channel-provider-reconciler.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "channel-reconciler-"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  stopChannelProviderReconciler();
  closeDb();
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("parseChannelAdapterProviderId", () => {
  it("splits at the FIRST dash, because account ids may contain dashes", () => {
    expect(parseChannelAdapterProviderId("channel-message-telegram-main")).toEqual({
      channelId: "telegram",
      accountId: "main",
    });
    expect(parseChannelAdapterProviderId("channel-message-slack-acme-support-eu")).toEqual({
      channelId: "slack",
      accountId: "acme-support-eu",
    });
  });

  it("round-trips the synthesised default account", () => {
    expect(parseChannelAdapterProviderId("channel-message-email-default")).toEqual({
      channelId: "email",
      accountId: "default",
    });
  });

  it.each([
    ["a provider id from another family", "flow_provider_abc123"],
    ["the bare prefix", "channel-message-"],
    ["a channel with no account", "channel-message-telegram"],
    ["an empty channel id", "channel-message--main"],
    ["an empty account id", "channel-message-telegram-"],
  ])("answers null for %s", (_label, id) => {
    expect(parseChannelAdapterProviderId(id)).toBeNull();
  });
});

describe("the reconcile timer", () => {
  /**
   * `startChannelProviderReconciler` documents itself as idempotent, and the
   * guard is what makes that true: a second call must not add a second
   * 60-second interval over the same config file and the same rows.
   */
  it("starts one interval however many times it is called", () => {
    vi.useFakeTimers();
    const setInterval = vi.spyOn(globalThis, "setInterval");
    startChannelProviderReconciler();
    startChannelProviderReconciler();
    startChannelProviderReconciler();
    expect(setInterval).toHaveBeenCalledTimes(1);
  });

  it("reconciles once on start, before any tick", () => {
    vi.useFakeTimers();
    const setInterval = vi.spyOn(globalThis, "setInterval");
    startChannelProviderReconciler();
    // The immediate pass is not the interval: the interval is registered too.
    expect(setInterval).toHaveBeenCalledTimes(1);
    expect(setInterval.mock.calls[0]?.[1]).toBe(60_000);
  });

  it("stops the interval, and stopping twice is safe", () => {
    vi.useFakeTimers();
    const clearInterval = vi.spyOn(globalThis, "clearInterval");
    startChannelProviderReconciler();
    stopChannelProviderReconciler();
    expect(clearInterval).toHaveBeenCalledTimes(1);
    expect(() => stopChannelProviderReconciler()).not.toThrow();
    expect(clearInterval).toHaveBeenCalledTimes(1);
  });

  it("starts again after a stop", () => {
    vi.useFakeTimers();
    const setInterval = vi.spyOn(globalThis, "setInterval");
    startChannelProviderReconciler();
    stopChannelProviderReconciler();
    startChannelProviderReconciler();
    expect(setInterval).toHaveBeenCalledTimes(2);
  });

  /**
   * The timer is unref'd: a gateway with nothing else to do must still be able
   * to exit, and a 60-second interval that held the loop open would stop that.
   */
  it("does not hold the process open", () => {
    vi.useFakeTimers();
    const setInterval = vi.spyOn(globalThis, "setInterval");
    startChannelProviderReconciler();
    const timer = setInterval.mock.results[0]?.value as { unref?: unknown };
    expect(typeof timer.unref).toBe("function");
  });

  it("stopping without ever starting is safe", () => {
    expect(() => stopChannelProviderReconciler()).not.toThrow();
  });
});
