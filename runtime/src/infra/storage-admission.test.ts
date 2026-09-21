import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StatfsFn } from "./resource-disk.js";
import {
  STORAGE_ADMISSION_RESERVE_BYTES,
  resetStorageAdmissionForTests,
  reserveStorage,
  type StorageDemand,
} from "./storage-admission.js";

const GIB = 1024 * 1024 * 1024;

let root = "";

/** A filesystem of a fixed size, so the margins can be driven exactly. */
function fixedStatfs(totalBytes: number, freeBytes: number): StatfsFn {
  return async () => ({ totalBytes, freeBytes });
}

beforeEach(async () => {
  resetStorageAdmissionForTests();
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "storage-admission-"));
});

afterEach(async () => {
  resetStorageAdmissionForTests();
  await fsp.rm(root, { recursive: true, force: true });
});

function demand(name: string, peakBytes: number): StorageDemand {
  return { path: path.join(root, name), peakBytes, label: name };
}

describe("admitting a write against a filesystem", () => {
  it("admits when the projected free space clears every margin", async () => {
    const admitted = await reserveStorage({
      demands: [demand("one.bin", 1 * GIB)],
      statfs: fixedStatfs(100 * GIB, 50 * GIB),
    });
    expect(admitted.ok).toBe(true);
  });

  it("refuses when the absolute reserve would be eaten", async () => {
    // 3 GiB free, 2 GiB wanted: 1 GiB projected, under the two-gibibyte floor.
    const admitted = await reserveStorage({
      demands: [demand("one.bin", 2 * GIB)],
      statfs: fixedStatfs(10 * GIB, 3 * GIB),
    });
    expect(admitted).toMatchObject({ ok: false, reason: "insufficient_space" });
  });

  it("refuses on the capacity fraction where the absolute reserve alone would pass", async () => {
    // A 1 TiB volume: one per cent is ~10.2 GiB, well above the 2 GiB floor, so
    // this case can only fail on the fraction. That is the whole point of
    // having three margins rather than one.
    const admitted = await reserveStorage({
      demands: [demand("one.bin", 1 * GIB)],
      statfs: fixedStatfs(1024 * GIB, 6 * GIB),
    });
    expect(admitted).toMatchObject({ ok: false, reason: "insufficient_space" });
    expect(6 * GIB - 1 * GIB).toBeGreaterThan(STORAGE_ADMISSION_RESERVE_BYTES);
  });

  it("refuses on the peak fraction where both other margins would pass", async () => {
    // A 200 GiB volume with 120 GiB free, asked for 100 GiB. Projected free is
    // 20 GiB; the three margins are 2 GiB absolute, 2 GiB (one per cent of 200)
    // and 25 GiB (a quarter of the peak). Only the last refuses it, which is
    // why there are three rather than one.
    const admitted = await reserveStorage({
      demands: [demand("one.bin", 100 * GIB)],
      statfs: fixedStatfs(200 * GIB, 120 * GIB),
    });
    expect(admitted).toMatchObject({ ok: false, reason: "insufficient_space" });
    expect(admitted.ok ? "" : admitted.detail).toContain("must stay free");
  });

  it("refuses a size it cannot use rather than guessing one", async () => {
    for (const peak of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const admitted = await reserveStorage({
        demands: [demand("one.bin", peak)],
        statfs: fixedStatfs(100 * GIB, 50 * GIB),
      });
      expect(admitted).toMatchObject({ ok: false, reason: "unknown_size" });
    }
  });

  it("refuses when capacity cannot be read, inverting the sampler's fail-open", async () => {
    // `sampleDiskMounts` DROPS a target it cannot measure, because an unknown
    // mount must not read as a full one on a dashboard. Admission needs the
    // other direction and this is the case that proves it took it.
    const admitted = await reserveStorage({
      demands: [demand("one.bin", 1024)],
      statfs: async () => {
        throw new Error("statfs is not available here");
      },
    });
    expect(admitted).toMatchObject({ ok: false, reason: "capacity_unreadable" });
  });
});

describe("two transfers asking at once", () => {
  it("cannot together oversubscribe the disk", async () => {
    // 20 GiB free on a 100 GiB volume. Each transfer wants 12 GiB: one fits,
    // two do not. Without reservations BOTH would measure 20 GiB free before
    // either wrote a byte, and the volume would end up 4 GiB over.
    const statfs = fixedStatfs(100 * GIB, 20 * GIB);
    const first = await reserveStorage({ demands: [demand("first.bin", 12 * GIB)], statfs });
    expect(first.ok).toBe(true);
    const second = await reserveStorage({ demands: [demand("second.bin", 12 * GIB)], statfs });
    expect(second).toMatchObject({ ok: false, reason: "insufficient_space" });
    expect(second.ok ? "" : second.detail).toContain("already promised");
  });

  it("started truly in parallel, still only one gets in", async () => {
    // The sequential case above could pass against code that reserved before
    // measuring, or after. This one interleaves the two admissions across the
    // same await points, which is the shape the race actually takes.
    const statfs = fixedStatfs(100 * GIB, 20 * GIB);
    const [left, right] = await Promise.all([
      reserveStorage({ demands: [demand("left.bin", 12 * GIB)], statfs }),
      reserveStorage({ demands: [demand("right.bin", 12 * GIB)], statfs }),
    ]);
    expect([left.ok, right.ok].filter(Boolean)).toHaveLength(1);
  });

  it("gives the room back when the first one finishes", async () => {
    const statfs = fixedStatfs(100 * GIB, 20 * GIB);
    const first = await reserveStorage({ demands: [demand("first.bin", 12 * GIB)], statfs });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    first.reservation.release();
    // Released twice on purpose: a caller with a `finally` inside a `finally`
    // must not hand the same bytes back twice and open a hole.
    first.reservation.release();
    const second = await reserveStorage({ demands: [demand("second.bin", 12 * GIB)], statfs });
    expect(second.ok).toBe(true);
  });
});

describe("a write that lands on two paths", () => {
  it("adds the peaks when both are on one filesystem", async () => {
    // The download's real shape: a partial in the managed temp root and the
    // published copy in a workspace. On one volume they exist at the same time,
    // so the room needed is both of them -- 18 GiB, which does not fit in 20
    // once the margins are taken, although either alone would.
    const statfs = fixedStatfs(100 * GIB, 20 * GIB);
    const together = await reserveStorage({
      demands: [demand("partial.part", 9 * GIB), demand("published.bin", 9 * GIB)],
      statfs,
    });
    expect(together).toMatchObject({ ok: false, reason: "insufficient_space" });
    const alone = await reserveStorage({ demands: [demand("partial.part", 9 * GIB)], statfs });
    expect(alone.ok).toBe(true);
  });
});

describe("what a refusal is allowed to say", () => {
  it("never names the path, because the refusal reaches the other instance", async () => {
    // `docs/files.md` forbids a private filesystem path crossing with a failure
    // reason, and this detail becomes an A2A transfer's `storage_refused` in
    // BOTH chats. Asserted as the ABSENCE of the root rather than as one
    // expected sentence, so a reworded detail that reintroduced the path would
    // still fail.
    const refused = await reserveStorage({
      demands: [demand("secret-project.bin", 2 * GIB)],
      statfs: fixedStatfs(10 * GIB, 3 * GIB),
    });
    expect(refused.ok).toBe(false);
    const detail = refused.ok ? "" : refused.detail;
    expect(detail).not.toContain(root);
    expect(detail).toContain("secret-project.bin");
  });

  it("says the destination when the caller gave no label, rather than the path", async () => {
    const refused = await reserveStorage({
      demands: [{ path: path.join(root, "unlabelled.bin"), peakBytes: 2 * GIB }],
      statfs: fixedStatfs(10 * GIB, 3 * GIB),
    });
    expect(refused.ok).toBe(false);
    const detail = refused.ok ? "" : refused.detail;
    expect(detail).not.toContain(root);
    expect(detail).toContain("the destination");
  });

  it("keeps the path out of an unreadable-capacity refusal too", async () => {
    const refused = await reserveStorage({
      demands: [demand("nowhere.bin", 1024)],
      statfs: async () => {
        throw new Error("statfs is not available here");
      },
    });
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.detail).not.toContain(root);
  });
});

describe("rechecking while the work runs", () => {
  it("does not refuse the transfer that holds the reservation", async () => {
    const statfs = fixedStatfs(100 * GIB, 20 * GIB);
    const admitted = await reserveStorage({ demands: [demand("one.bin", 12 * GIB)], statfs });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) {
      return;
    }
    // Its own 12 GiB is excluded, so the same measurement that admitted it
    // still admits it. Counted twice, this would refuse.
    expect(await admitted.reservation.revalidate()).toMatchObject({ ok: true });
  });

  it("refuses when another process has taken the room since", async () => {
    let freeBytes = 20 * GIB;
    const statfs: StatfsFn = async () => ({ totalBytes: 100 * GIB, freeBytes });
    const admitted = await reserveStorage({ demands: [demand("one.bin", 12 * GIB)], statfs });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) {
      return;
    }
    freeBytes = 3 * GIB;
    expect(await admitted.reservation.revalidate()).toMatchObject({
      ok: false,
      reason: "insufficient_space",
    });
  });

  it("takes the remaining bytes rather than the original peak", async () => {
    // Bytes that have landed are in the filesystem's own measurement now.
    // Asking again for the whole peak would make the check strictly stricter
    // the longer a transfer ran, and would eventually kill a healthy one.
    let freeBytes = 20 * GIB;
    const statfs: StatfsFn = async () => ({ totalBytes: 100 * GIB, freeBytes });
    const admitted = await reserveStorage({ demands: [demand("one.bin", 12 * GIB)], statfs });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) {
      return;
    }
    freeBytes = 9 * GIB;
    expect(await admitted.reservation.revalidate()).toMatchObject({ ok: false });
    expect(
      await admitted.reservation.revalidate([demand("one.bin", 1 * GIB)]),
    ).toMatchObject({ ok: true });
  });
});
