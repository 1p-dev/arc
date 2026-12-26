/** One answer per call to "which account pool pays", held from the moment it connects to its end. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const settle = vi.hoisted(() => vi.fn(async (_line: unknown): Promise<unknown> => ({ kind: "settled" })));
vi.mock("player-one/plugin-sdk/speech-runtime", () => ({ settlePhoneLinePool: settle }));

import { CallPools } from "./call-pool.js";
import { VoiceCallConfigSchema } from "./config.js";
import { CallRecordSchema, type CallRecord } from "./types.js";

const PROJECT = { id: "p-1", name: "Reception" };

const config = (over: Record<string, unknown> = {}) =>
  VoiceCallConfigSchema.parse({ fromNumber: "+15550000000", ...over });

const call = (over: Partial<CallRecord> = {}): CallRecord => ({
  callId: "call-1",
  providerCallId: "CA-1",
  provider: "twilio",
  direction: "inbound",
  state: "answered",
  from: "+15550001111",
  to: "+15550000000",
  startedAt: 1,
  transcript: [],
  processedEventIds: [],
  ...over,
});

beforeEach(() => {
  settle.mockReset().mockResolvedValue({ kind: "settled", poolId: "studio", project: PROJECT });
});

describe("CallPools", () => {
  it("asks once per call, for the chat the call runs in, and holds the answer when the settings change", async () => {
    const pools = new CallPools(config());
    const live = call();
    const [first, second] = await Promise.all([pools.of(live), pools.of(live)]);
    settle.mockResolvedValue({ kind: "settled", poolId: "other" });

    expect(first).toEqual({ kind: "settled", pool: { poolId: "studio", project: PROJECT } });
    expect(second).toEqual(first);
    expect(await pools.of(live)).toEqual(first);
    expect(settle.mock.calls).toEqual([[{ line: "+15550000000", sessionKey: "voice:15550001111" }]]);
  });

  it("goes on from the same pool for a call restored from its record", async () => {
    const live = call();
    await new CallPools(config()).of(live);
    settle.mockResolvedValue({ kind: "settled", poolId: "other" });
    const restored = CallRecordSchema.parse(JSON.parse(JSON.stringify(live)));

    expect(await new CallPools(config({ responsePoolId: "other" })).of(restored)).toEqual({
      kind: "settled",
      pool: { poolId: "studio", project: PROJECT },
    });
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it("holds the Default Pool too, when nothing names another as the call connects", async () => {
    settle.mockResolvedValue({ kind: "settled", project: PROJECT });
    const pools = new CallPools(config());
    const live = call();
    await pools.of(live);
    settle.mockResolvedValue({ kind: "settled", poolId: "other" });
    expect(await pools.of(live)).toEqual({ kind: "settled", pool: { project: PROJECT } });
  });

  it("keeps no refusal as the call's pool", async () => {
    const refusal = { kind: "refused", line: "+15550000000", project: "Reception", reason: "Not read." };
    settle.mockResolvedValue(refusal);
    const live = call();
    expect(await new CallPools(config()).of(live)).toEqual(refusal);
    expect(live.metadata?.accountPool).toBeUndefined();
  });

  it("asks for a withheld number's own chat, and before a call for the number's", async () => {
    const pools = new CallPools(config({ responsePoolId: "reception" }));
    await pools.of(call({ from: "anonymous" }));
    await pools.before("+15550000000");
    await pools.before(undefined);
    expect(settle.mock.calls.map(([asked]) => asked)).toEqual([
      { line: "+15550000000", poolId: "reception", sessionKey: "voice:call:call-1" },
      { line: "+15550000000", poolId: "reception", sessionKey: "voice:15550000000" },
      { line: "+15550000000", poolId: "reception", sessionKey: undefined },
    ]);
  });
});
