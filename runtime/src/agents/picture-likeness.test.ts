import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sampleRgb } from "../branding/transcode.js";
import { resolveAvatarPoolDir } from "../canon/avatar-assets.js";
import { isSamePicture, meanDifference, SAME_PICTURE_MAX_MEAN_DIFFERENCE } from "./picture-likeness.js";

/**
 * Whether two pictures are the same one, at any size and in any encoding: what
 * lets the full-size migration make an operator's spare-pool face again from
 * its shipped file without ever replacing the operator's own upload that a
 * stale digest happens to name. Real sharp, and the repository's own spare
 * pool, so the bound is measured on the faces it has to tell apart.
 */

async function sharpOf() {
  return (await import("sharp")).default;
}

/** The old encoding of a picture: 250 px on the long edge, a 256-color palette PNG. */
async function asOldPicture(original: Buffer): Promise<Buffer> {
  const sharp = await sharpOf();
  return await sharp(original)
    .resize(250, 250, { fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 9, palette: true, effort: 7 })
    .toBuffer();
}

async function solid(colour: string, width = 300, height = 300): Promise<Buffer> {
  const sharp = await sharpOf();
  return await sharp({ create: { width, height, channels: 3, background: colour } })
    .png()
    .toBuffer();
}

/** The shipped pool faces, in a fixed order. */
function poolFaces(): Buffer[] {
  const dir = resolveAvatarPoolDir();
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".webp"))
    .toSorted()
    .map((name) => fs.readFileSync(path.join(dir, name)));
}

describe("whether two pictures are the same one", () => {
  it("is true for one picture at another size and in the old palette encoding, for every shipped pool face", async () => {
    const faces = poolFaces();
    expect(faces.length, "the repository ships no pool faces").toBeGreaterThan(20);

    const worst: number[] = [];
    for (const face of faces) {
      const old = await asOldPicture(face);
      const difference = meanDifference(await sampleRgb(old, 48), await sampleRgb(face, 48));
      worst.push(difference);
      expect(await isSamePicture(old, face)).toBe(true);
    }

    // Room under the bound, so a face that quantizes a little worse still passes.
    // Measured on the 187 faces of 21 Nov 2026: the worst was 3.2, the mean 2.2.
    expect(Math.max(...worst)).toBeLessThan(SAME_PICTURE_MAX_MEAN_DIFFERENCE * 0.75);
  }, 120_000);

  it("is false for any two different shipped pool faces, with room over the bound", async () => {
    const looks = await Promise.all(poolFaces().map((face) => sampleRgb(face, 48)));

    let closest = Number.POSITIVE_INFINITY;
    for (let first = 0; first < looks.length; first += 1) {
      for (let second = first + 1; second < looks.length; second += 1) {
        closest = Math.min(closest, meanDifference(looks[first], looks[second]));
      }
    }

    // Room over the bound: the closest pair of the 187 faces of 21 Nov 2026 was 14.8 apart (the median pair 53).
    expect(closest).toBeGreaterThan(SAME_PICTURE_MAX_MEAN_DIFFERENCE * 2);
  }, 120_000);

  it("is false for another picture, and for a picture and a stranger's upload of a flat color", async () => {
    const [face] = poolFaces();
    expect(await isSamePicture(await solid("#4f46e5"), face)).toBe(false);
    expect(await isSamePicture(await solid("#4f46e5"), await solid("#16a34a"))).toBe(false);
  });

  it("does not mind the aspect or the size: the same flat picture at two shapes is the same", async () => {
    expect(await isSamePicture(await solid("#4f46e5", 300, 300), await solid("#4f46e5", 1024, 700))).toBe(true);
  });

  it("is false, not an error, when either side will not decode", async () => {
    const [face] = poolFaces();
    expect(await isSamePicture(Buffer.from("just text"), face)).toBe(false);
    expect(await isSamePicture(face, Buffer.alloc(0))).toBe(false);
  });

  it("flattens a transparent picture onto white, as the same picture drawn on white", async () => {
    const sharp = await sharpOf();
    const clear = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();

    expect(await isSamePicture(clear, await solid("#ffffff", 64, 64))).toBe(true);
  });
});
