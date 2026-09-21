import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { LIMITS } from "./contract.js";
import { pinSource, verifiedRange } from "./source.js";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
it("sends from the already verified buffer and refuses a later changed chunk", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "transfer-source-"));
  roots.push(root);
  const file = path.join(root, "file");
  const original = Buffer.alloc(LIMITS.chunkBytes * 2, 0x61);
  await fsp.writeFile(file, original);
  const pinned = await pinSource({ handle: await fsp.open(file, "r") });
  const opened = await verifiedRange({ handle: await fsp.open(file, "r") }, pinned, 0, original.length - 1);
  await fsp.writeFile(file, Buffer.alloc(original.length, 0x62));
  const parts: Buffer[] = [];
  await expect(
    (async () => {
      for await (const part of opened.stream) {
        parts.push(part as Buffer);
      }
    })(),
  ).rejects.toMatchObject({ reason: "content_changed" });
  expect(Buffer.concat(parts)).toEqual(original.subarray(0, LIMITS.chunkBytes));
  await opened.close();
});
it("allows metadata-only touches but refuses inode substitution", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "transfer-source-"));
  roots.push(root);
  const file = path.join(root, "file");
  await fsp.writeFile(file, "bytes");
  const pinned = await pinSource({ handle: await fsp.open(file, "r") });
  await fsp.utimes(file, new Date(), new Date(Date.now() + 10000));
  const opened = await verifiedRange({ handle: await fsp.open(file, "r") }, pinned, 0, 4);
  const parts: Buffer[] = [];
  for await (const part of opened.stream) {
    parts.push(part as Buffer);
  }
  expect(Buffer.concat(parts).toString()).toBe("bytes");
  await fsp.rename(file, `${file}.old`);
  await fsp.writeFile(file, "bytes");
  await expect(verifiedRange({ handle: await fsp.open(file, "r") }, pinned, 0, 4)).rejects.toMatchObject({
    reason: "content_changed",
  });
});
