// A harness agent's first picture is drawn from its harness's mark (`picture.ts`). The mark is the UI's file, which
// the runtime cannot reach because it ships without the UI, so the runtime keeps a copy among its avatar assets. This
// fails when a copy drifts from the UI's file, when the canon names an SVG mark the runtime has no copy of, or when the
// picture stops being the mark centred on its harness's tint at full size.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveAvatarAssetsDir } from "../../canon/avatar-assets.js";
import { HARNESS_IDS, HARNESSES } from "../../canon/harnesses/index.js";
import { CREATABLE_HARNESSES } from "./creatable.js";
import { HARNESS_PICTURE_EDGE } from "./picture-draw.js";
import {
  composeHarnessPicture,
  HARNESS_LOGO_ASSET_DIR,
  harnessLogoAsset,
  readHarnessPictureSource,
} from "./picture.js";

const sharp = (await import("sharp")).default;
const uiPublic = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "ui", "public");
const assets = resolveAvatarAssetsDir({ preferDist: false });
const drawn = HARNESS_IDS.filter((id) => harnessLogoAsset(id) !== undefined);

/** The RGB of one pixel of a PNG. */
async function pixel(png: Buffer, x: number, y: number): Promise<[number, number, number]> {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return [data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0];
}

function rgbOf(hex: string): [number, number, number] {
  return [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16)) as [number, number, number];
}

describe("the runtime's copy of each harness's mark", () => {
  it.each(drawn)("%s's is the UI's file, byte for byte", (id) => {
    const copy = fs.readFileSync(path.join(assets, harnessLogoAsset(id) ?? ""));
    expect(copy.equals(fs.readFileSync(path.join(uiPublic, HARNESSES[id].logo ?? "")))).toBe(true);
  });

  it("is carried for every SVG mark with a tint and for nothing else", () => {
    const carried = fs.readdirSync(path.join(assets, HARNESS_LOGO_ASSET_DIR)).toSorted();
    expect(carried).toEqual(drawn.map((id) => path.basename(harnessLogoAsset(id) ?? "")).toSorted());
  });

  it("exists for every harness an agent can be made on that has a mark, as an SVG with a hex tint", () => {
    for (const id of CREATABLE_HARNESSES.filter((each) => HARNESSES[each].logo)) {
      expect(harnessLogoAsset(id), id).toBeDefined();
    }
    for (const id of drawn) {
      expect(HARNESSES[id].avatarTint, id).toMatch(/^#[0-9A-Fa-f]{6}$/u);
    }
  });
});

describe("a harness agent's picture", () => {
  it.each(drawn)("for %s is its mark drawn at full size, centred on its tint", async (id) => {
    const picture = await composeHarnessPicture(id, assets);
    expect(picture.ok, id).toBe(true);
    const bytes = picture.ok ? picture.bytes : Buffer.alloc(0);
    expect(await sharp(bytes).metadata()).toMatchObject({
      format: "png",
      width: HARNESS_PICTURE_EDGE,
      height: HARNESS_PICTURE_EDGE,
    });
    const tint = rgbOf(HARNESSES[id].avatarTint ?? "");
    expect(await pixel(bytes, 4, 4)).toEqual(tint);
    expect(await pixel(bytes, HARNESS_PICTURE_EDGE - 5, HARNESS_PICTURE_EDGE - 5)).toEqual(tint);
    // The mark is somewhere on the middle row.
    const row = await Promise.all(
      Array.from({ length: 33 }, (_, n) => pixel(bytes, 192 + n * 20, HARNESS_PICTURE_EDGE / 2)),
    );
    expect(row.some((rgb) => rgb.join() !== tint.join())).toBe(true);
  });

  it("records a digest of its mark, tint and layout, the same on every read", async () => {
    const first = await readHarnessPictureSource("claude", assets);
    const again = await readHarnessPictureSource("claude", assets);
    expect(first.ok && again.ok && first.digest === again.digest).toBe(true);
    const codex = await readHarnessPictureSource("codex", assets);
    expect(first.ok && codex.ok && first.digest !== codex.digest).toBe(true);
  });

  it("is none for a harness with no SVG mark, or a copy that is missing", async () => {
    expect(await composeHarnessPicture("opencode", assets)).toEqual({
      ok: false,
      reason: "no_mark",
    });
    expect(await composeHarnessPicture("gemini", assets)).toEqual({ ok: false, reason: "no_mark" });
    expect(await composeHarnessPicture("claude", path.join(assets, "nowhere"))).toMatchObject({
      ok: false,
      reason: "unreadable",
    });
  });
});
