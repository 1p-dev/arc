import { beforeEach, describe, expect, it, vi } from "vitest";
import { curatedSuccessor } from "../catalog/curated-models.js";
import type { SessionEntry } from "../config/sessions/types.js";

type Update = (entry: SessionEntry) => Promise<Partial<SessionEntry> | null>;
const calls: Array<{ storePath: string; sessionKey: string; update: Update }> = [];

vi.mock("../config/sessions/store.runtime.js", () => ({
  updateSessionStoreEntry: vi.fn(async (params: { storePath: string; sessionKey: string; update: Update }) => {
    calls.push(params);
    return null;
  }),
}));

const { supersedeSessionModelPin } = await import("./superseded-model-pin.js");
const { settleOffPathEntryWrites } = await import("./off-path-entry-writes.js");
const { updateSessionStoreEntry } = await import("../config/sessions/store.runtime.js");

// The successor is read from the catalogue so a later move changes the map, not this file.
const OPUS_NEXT = curatedSuccessor("anthropic", "claude-opus-5")!;

function entry(fields: Partial<SessionEntry>): SessionEntry {
  return { sessionId: "s1", updatedAt: 1, ...fields } as SessionEntry;
}

beforeEach(() => {
  calls.length = 0;
});

describe("supersedeSessionModelPin", () => {
  it("moves the pin in memory at once, keeping the provider field", () => {
    const e = entry({ providerOverride: "anthropic", modelOverride: "claude-opus-5" });
    expect(supersedeSessionModelPin({ entry: e })).toBe(true);
    expect(e).toMatchObject({ providerOverride: "anthropic", modelOverride: OPUS_NEXT });
  });

  it("keeps a provider/model pin in that shape", () => {
    const e = entry({ modelOverride: "anthropic/claude-opus-5" });
    supersedeSessionModelPin({ entry: e });
    expect(e.modelOverride).toBe(`anthropic/${OPUS_NEXT}`);
  });

  it("leaves current, unknown and provider-less pins alone, and writes nothing", async () => {
    for (const fields of [
      { providerOverride: "anthropic", modelOverride: OPUS_NEXT },
      { providerOverride: "player-one-dev-fake", modelOverride: "echo-32k" },
      { modelOverride: "claude-opus-5" },
      {},
    ]) {
      const e = entry(fields);
      expect(supersedeSessionModelPin({ entry: e, storePath: "/s", sessionKey: "k" })).toBe(false);
      expect(e.modelOverride).toBe(fields.modelOverride);
    }
    await vi.waitFor(() => expect(calls).toHaveLength(0));
  });

  it("persists that one entry, and only while it still names the superseded model", async () => {
    const e = entry({ providerOverride: "anthropic", modelOverride: "claude-opus-5" });
    supersedeSessionModelPin({ entry: e, storePath: "/store", sessionKey: "agent:main:c1" });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const [{ storePath, sessionKey, update }] = calls;
    expect({ storePath, sessionKey }).toEqual({ storePath: "/store", sessionKey: "agent:main:c1" });
    expect(await update(entry({ providerOverride: "anthropic", modelOverride: "claude-opus-5" }))).toEqual({
      modelOverride: OPUS_NEXT,
    });
    // The operator picked something else in between: that pick wins.
    expect(await update(entry({ providerOverride: "anthropic", modelOverride: "claude-sonnet-5" }))).toBeNull();
  });

  it("leaves a store write that code removing the store can wait for", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(updateSessionStoreEntry).mockImplementationOnce(async (params) => {
      calls.push(params as (typeof calls)[number]);
      await held;
      return null;
    });
    const e = entry({ providerOverride: "anthropic", modelOverride: "claude-opus-5" });
    supersedeSessionModelPin({ entry: e, storePath: "/store", sessionKey: "agent:main:owned" });

    let settled = false;
    const settling = settleOffPathEntryWrites().then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(settled).toBe(false);
    release();
    await settling;
    expect(settled).toBe(true);
  });
});
