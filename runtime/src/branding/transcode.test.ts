import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  active: 0,
  peak: 0,
  started: 0,
  releases: [] as Array<(err?: Error) => void>,
}));

vi.mock("sharp", () => ({
  default: (input: Buffer) => ({
    rotate() {
      return this;
    },
    resize() {
      return this;
    },
    webp() {
      return this;
    },
    toBuffer: () =>
      new Promise<Buffer>((resolve, reject) => {
        state.active += 1;
        state.started += 1;
        state.peak = Math.max(state.peak, state.active);
        state.releases.push((err) => {
          state.active -= 1;
          if (err) {
            reject(err);
          } else {
            resolve(Buffer.concat([Buffer.from("webp:"), input]));
          }
        });
      }),
  }),
}));

import { AVATAR_TRANSCODE_MAX_CONCURRENT, encodeAvatarWebp } from "./transcode.js";

describe("avatar transcode concurrency bound", () => {
  it("runs at most AVATAR_TRANSCODE_MAX_CONCURRENT transcodes at once and drains queued callers in order", async () => {
    state.active = 0;
    state.peak = 0;
    state.started = 0;
    state.releases = [];

    const total = AVATAR_TRANSCODE_MAX_CONCURRENT + 4;
    const settledPromises = Array.from({ length: total }, (_, idx) =>
      encodeAvatarWebp(Buffer.from(`img-${idx}`), 250).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      ),
    );

    // Wait for initial batch to acquire slots and invoke sharp.
    await vi.waitFor(() => {
      expect(state.started).toBe(AVATAR_TRANSCODE_MAX_CONCURRENT);
    });
    expect(state.active).toBe(AVATAR_TRANSCODE_MAX_CONCURRENT);
    expect(state.peak).toBe(AVATAR_TRANSCODE_MAX_CONCURRENT);

    // Fail the first slot to verify a failing transcode still releases its slot for waiting callers.
    const firstRelease = state.releases.shift()!;
    firstRelease(new Error("decode failed"));

    await vi.waitFor(() => {
      expect(state.started).toBe(AVATAR_TRANSCODE_MAX_CONCURRENT + 1);
    });
    expect(state.peak).toBe(AVATAR_TRANSCODE_MAX_CONCURRENT);

    // Drain the rest of the queue.
    let completed = 1;
    while (completed < total) {
      await vi.waitFor(() => {
        expect(state.releases.length).toBeGreaterThan(0);
      });
      const release = state.releases.shift()!;
      release();
      completed += 1;
    }

    const settled = await Promise.all(settledPromises);
    expect(settled[0]?.status).toBe("rejected");
    for (let i = 1; i < total; i += 1) {
      expect(settled[i]).toEqual({ status: "fulfilled", value: Buffer.from(`webp:img-${i}`) });
    }
    expect(state.active).toBe(0);
    expect(state.peak).toBe(AVATAR_TRANSCODE_MAX_CONCURRENT);
  });
});
