/**
 * Every extraction from a staged backup holds the space its entries' declared
 * sizes need, under the runtime's storage policy (`infra/storage-admission.ts`),
 * and writes nothing when that space is not there. The declared size is what
 * the zip reader holds each entry's bytes to, so the sum bounds what lands.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const admission = vi.hoisted(() => ({
  demands: [] as Array<{ path: string; peakBytes: number }>,
  answer: "admit" as "admit" | "refuse",
  released: 0,
}));
vi.mock("../infra/storage-admission.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/storage-admission.js")>()),
  reserveStorage: async (params: { demands: ReadonlyArray<{ path: string; peakBytes: number }> }) => {
    admission.demands.push(...params.demands.map((demand) => ({ path: demand.path, peakBytes: demand.peakBytes })));
    return admission.answer === "admit"
      ? {
          ok: true as const,
          reservation: {
            release: () => {
              admission.released += 1;
            },
            revalidate: async () => ({ ok: true as const }),
          },
        }
      : { ok: false as const, reason: "insufficient_space" as const, detail: "no room in this test" };
  },
}));

const { StagedArchive } = await import("./import-archive.js");
const { ZipPartWriter } = await import("./zip-stream.js");

let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "backup-extract-admission-")));
  admission.demands = [];
  admission.answer = "admit";
  admission.released = 0;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function openOnePart(): ReturnType<typeof StagedArchive.open> {
  const outDir = path.join(tmp, "parts");
  fs.mkdirSync(outDir);
  const writer = new ZipPartWriter({ outDir, exportId: "admitexp", compressionLevel: 9 });
  await writer.append("skills/a/SKILL.md", "# a\n");
  await writer.append("skills/a/big.bin", Buffer.alloc(4096, 7));
  const [part] = await writer.close();
  return await StagedArchive.open("admitimp", [{ partNumber: 1, path: part.path }], "admitexp");
}

describe("extracting from a staged backup", () => {
  it("holds the declared bytes of what it writes while it writes them", async () => {
    const archive = await openOnePart();
    try {
      const dest = path.join(tmp, "out");
      expect(await archive.extractPrefix("skills/a/", dest)).toBe(2);
      expect(admission.demands).toEqual([{ path: dest, peakBytes: 4 + 4096 }]);
      expect(admission.released).toBe(1);
      expect(fs.readFileSync(path.join(dest, "skills/a/big.bin")).length).toBe(4096);

      await archive.extractTo("skills/a/SKILL.md", path.join(tmp, "one"));
      expect(admission.demands.at(-1)).toEqual({ path: path.join(tmp, "one"), peakBytes: 4 });
    } finally {
      archive.close();
    }
  });

  it("writes nothing when the storage policy has no room for it", async () => {
    const archive = await openOnePart();
    admission.answer = "refuse";
    try {
      const dest = path.join(tmp, "refused");
      await expect(archive.extractPrefix("skills/a/", dest)).rejects.toThrow(/not room to read this backup/);
      await expect(archive.extractTo("skills/a/big.bin", dest)).rejects.toThrow(/not room/);
      expect(fs.existsSync(dest)).toBe(false);
    } finally {
      archive.close();
    }
  });
});
