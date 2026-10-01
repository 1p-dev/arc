/** @vitest-environment jsdom */

/**
 * Saving a backup into a folder the operator picked: a part resumes from what
 * is already saved, what arrived before a break is kept, a file already whole
 * is left alone even when its size was not known, and a range that is not the
 * rest of the file starts it again from the beginning.
 */
import { describe, expect, it } from "vitest";
import { saveToFolder, type SaveFolder } from "@/pages/backups/folder-download";

/** A folder whose files hold what was written and committed, as the File System Access API does. */
function folderWith(sizes: Record<string, number>) {
  const log: string[] = [];
  const folder: SaveFolder = {
    getFileHandle: async (name: string) => ({
      getFile: async () => ({ size: sizes[name] ?? 0 }),
      createWritable: async (options?: { keepExistingData?: boolean }) => {
        const keep = options?.keepExistingData === true;
        let size = keep ? (sizes[name] ?? 0) : 0;
        let position = 0;
        log.push(`open ${name}${keep ? " keeping" : ""}`);
        return {
          seek: async (to: number) => {
            position = to;
          },
          write: async (data: Uint8Array) => {
            position += data.byteLength;
            size = Math.max(size, position);
          },
          // Only a close commits: an abort leaves the file as it was.
          close: async () => {
            sizes[name] = size;
            log.push(`close ${name} ${size}`);
          },
          abort: async () => {
            log.push(`abort ${name}`);
          },
        };
      },
    }),
  };
  return { folder, sizes, log };
}

/** An answer: its status, where a 206 starts, and chunks of the given sizes, then an error when `breakAfter` is set. */
function answer(status: number, chunks: number[], options: { from?: number; total?: number; breakAfter?: boolean } = {}) {
  let index = 0;
  return {
    status,
    headers: {
      get: (name: string) =>
        name === "Content-Range" && status === 206
          ? `bytes ${options.from ?? 0}-${(options.from ?? 0) + chunks.reduce((a, b) => a + b, 0) - 1}/${options.total ?? 0}`
          : null,
    },
    body: {
      getReader: () => ({
        read: async () => {
          if (index < chunks.length) return { done: false, value: new Uint8Array(chunks[index++]) };
          if (options.breakAfter) throw new Error("connection reset");
          return { done: true };
        },
      }),
    },
  };
}

describe("saving into a folder", () => {
  it("keeps what arrived before a break, so the next try resumes from it", async () => {
    const { folder, sizes, log } = folderWith({});
    const asked: Array<string | undefined> = [];
    const answers = [answer(200, [4], { breakAfter: true }), answer(206, [6], { from: 4, total: 10 })];
    const fetcher = async (_url: string, init?: { headers?: Record<string, string> }) => {
      asked.push(init?.headers?.Range);
      return answers.shift()!;
    };
    const target = { name: "export-e1-part-001.zip", url: "/__files__/t1/part", bytes: 10 };
    await expect(saveToFolder(folder, target, () => undefined, fetcher)).rejects.toThrow("connection reset");
    expect(sizes["export-e1-part-001.zip"]).toBe(4);
    expect(log).toEqual(["open export-e1-part-001.zip", "close export-e1-part-001.zip 4"]);
    await saveToFolder(folder, target, () => undefined, fetcher);
    expect(asked).toEqual([undefined, "bytes=4-"]);
    expect(sizes["export-e1-part-001.zip"]).toBe(10);
  });

  it("leaves a manifest or note already saved whole, even with no size to check it against", async () => {
    const { folder, sizes, log } = folderWith({ "export-e1-info.txt": 5 });
    const seen: number[] = [];
    const fetcher = async () => ({ status: 416, headers: { get: () => "bytes */5" }, body: null });
    await saveToFolder(folder, { name: "export-e1-info.txt", url: "/__files__/ti/info", bytes: null }, (n) => seen.push(n), fetcher);
    expect(seen).toEqual([5]);
    expect(log).toEqual([]);
    expect(sizes["export-e1-info.txt"]).toBe(5);
  });

  it("starts a file again from the beginning when the range sent back is not the rest of it", async () => {
    const { folder, sizes, log } = folderWith({ "export-e1-part-002.zip": 4 });
    const asked: Array<string | undefined> = [];
    const answers = [answer(206, [10], { from: 0, total: 10 }), answer(200, [10])];
    const fetcher = async (_url: string, init?: { headers?: Record<string, string> }) => {
      asked.push(init?.headers?.Range);
      return answers.shift()!;
    };
    await saveToFolder(folder, { name: "export-e1-part-002.zip", url: "/__files__/t2/part", bytes: 10 }, () => undefined, fetcher);
    expect(asked).toEqual(["bytes=4-", undefined]);
    expect(log).toEqual(["open export-e1-part-002.zip", "close export-e1-part-002.zip 10"]);
    expect(sizes["export-e1-part-002.zip"]).toBe(10);
  });

  it("starts again when the server sends the whole file instead of the rest", async () => {
    const { folder, sizes, log } = folderWith({ "export-e1-part-003.zip": 4 });
    const fetcher = async () => answer(200, [10]);
    await saveToFolder(folder, { name: "export-e1-part-003.zip", url: "/__files__/t3/part", bytes: 10 }, () => undefined, fetcher);
    expect(log).toEqual(["open export-e1-part-003.zip", "close export-e1-part-003.zip 10"]);
    expect(sizes["export-e1-part-003.zip"]).toBe(10);
  });

  it("refuses an answer that is neither the file nor the rest of it", async () => {
    const { folder } = folderWith({});
    const fetcher = async () => answer(404, []);
    await expect(
      saveToFolder(folder, { name: "export-e1-part-004.zip", url: "/__files__/t4/part", bytes: 10 }, () => undefined, fetcher),
    ).rejects.toThrow("The server answered 404 for export-e1-part-004.zip.");
  });
});
