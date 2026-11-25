import { describe, expect, it } from "vitest";
import { SIDEKICK_FS_READ_DEFAULT_BYTES, SIDEKICK_FS_READ_MAX_BYTES } from "../../infra/sidekick-contract.js";
import type { SidekickFsRead } from "./nodes-files.js";
import { describeFsReadCut, joinFsReads, readFsFile } from "./nodes-fs-read.js";

/** A computer serving `bytes`, as Sidekick's `fs.read` does, recording each call. */
function computer(bytes: Buffer) {
  const calls: Array<{ offset?: number; maxBytes?: number }> = [];
  const readOnce = async (page: { offset?: number; maxBytes?: number }): Promise<SidekickFsRead> => {
    calls.push(page);
    const offset = page.offset ?? 0;
    const chunk = bytes.subarray(offset, offset + (page.maxBytes ?? SIDEKICK_FS_READ_DEFAULT_BYTES));
    return {
      path: "/f",
      encoding: "base64",
      content: chunk.toString("base64"),
      size: bytes.length,
      truncated: offset + chunk.length < bytes.length,
    };
  };
  return { calls, readOnce };
}

describe("a Sidekick file read, whole or in part", () => {
  it("reads a whole file in default-sized calls until it ends", async () => {
    const { calls, readOnce } = computer(Buffer.alloc(SIDEKICK_FS_READ_DEFAULT_BYTES * 2 + 7, 1));
    const span = await readFsFile(readOnce, {});
    expect(calls).toEqual([
      {},
      { offset: SIDEKICK_FS_READ_DEFAULT_BYTES, maxBytes: SIDEKICK_FS_READ_DEFAULT_BYTES },
      { offset: SIDEKICK_FS_READ_DEFAULT_BYTES * 2, maxBytes: SIDEKICK_FS_READ_DEFAULT_BYTES },
    ]);
    expect(span.bytes).toBe(SIDEKICK_FS_READ_DEFAULT_BYTES * 2 + 7);
    expect(span.nextOffset).toBeUndefined();
    expect(describeFsReadCut(span)).toBeUndefined();
  });

  it("reads no more than one call may answer, and says where the rest starts", async () => {
    const { calls, readOnce } = computer(Buffer.alloc(SIDEKICK_FS_READ_MAX_BYTES + 10, 1));
    const span = await readFsFile(readOnce, {});
    expect(calls).toHaveLength(SIDEKICK_FS_READ_MAX_BYTES / SIDEKICK_FS_READ_DEFAULT_BYTES);
    expect(span.bytes).toBe(SIDEKICK_FS_READ_MAX_BYTES);
    expect(span.nextOffset).toBe(SIDEKICK_FS_READ_MAX_BYTES);
    expect(describeFsReadCut(span)).toContain(`fs_read offset=${SIDEKICK_FS_READ_MAX_BYTES}`);
  });

  it("reads a page the model named as asked, once", async () => {
    const { calls, readOnce } = computer(Buffer.alloc(5_000_000, 1));
    const span = await readFsFile(readOnce, { offset: 10 });
    expect(calls).toEqual([{ offset: 10 }]);
    expect(span.nextOffset).toBe(10 + SIDEKICK_FS_READ_DEFAULT_BYTES);
  });

  it("stops when the computer sends nothing more, whatever it says", async () => {
    let calls = 0;
    const span = await readFsFile(
      async () => ({ path: "/f", encoding: "utf8", content: calls++ === 0 ? "abc" : "", truncated: true }),
      {},
    );
    expect(calls).toBe(2);
    expect(span).toMatchObject({ bytes: 3, nextOffset: 3 });
  });

  it("joins pages into one text when a character falls across their line", () => {
    const bytes = Buffer.from("a€b", "utf8");
    const pages: SidekickFsRead[] = [
      { path: "/f", encoding: "utf8", content: "a", size: 5, truncated: true },
      { path: "/f", encoding: "base64", content: bytes.subarray(1, 3).toString("base64"), size: 5, truncated: true },
      { path: "/f", encoding: "base64", content: bytes.subarray(3).toString("base64"), size: 5, truncated: false },
    ];
    expect(joinFsReads(pages)).toEqual({ path: "/f", encoding: "utf8", content: "a€b", size: 5, truncated: false });
  });

  it("keeps binary pages binary", () => {
    const pages: SidekickFsRead[] = [
      { path: "/f", encoding: "base64", content: Buffer.from([0xff]).toString("base64"), size: 2, truncated: true },
      { path: "/f", encoding: "base64", content: Buffer.from([0xfe]).toString("base64"), size: 2, truncated: false },
    ];
    expect(joinFsReads(pages)).toMatchObject({
      encoding: "base64",
      content: Buffer.from([0xff, 0xfe]).toString("base64"),
    });
  });
});
