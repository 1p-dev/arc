// A harness agent's first picture is made from its harness's mark (`picture.ts`). The mark is the UI's file,
// which the runtime cannot reach because it ships without the UI, so the runtime keeps a copy among its avatar
// assets. This fails when a copy drifts from the UI's file, or when the canon names a mark the runtime has no
// copy of.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sniffA2aPictureType } from "../../a2a/profile/picture-encode.js";
import { resolveAvatarAssetsDir } from "../../canon/avatar-assets.js";
import { HARNESS_IDS, HARNESSES } from "../../canon/harnesses/index.js";
import { agentPictureDigest } from "../../flowdown/runtime/agent-card-names.js";
import { HARNESS_LOGO_ASSET_DIR, harnessLogoAsset, readHarnessLogoPicture } from "./picture.js";
import { SEEDED_HARNESS_AGENTS } from "./seeded.js";

const uiPublic = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "ui", "public");
const assets = resolveAvatarAssetsDir({ preferDist: false });
const withMark = HARNESS_IDS.filter((id) => HARNESSES[id].logo);

describe("the runtime's copy of each harness's mark", () => {
  it.each(withMark)("%s's is the UI's file, byte for byte", (id) => {
    const copy = fs.readFileSync(path.join(assets, harnessLogoAsset(id) ?? ""));
    expect(copy.equals(fs.readFileSync(path.join(uiPublic, HARNESSES[id].logo ?? "")))).toBe(true);
  });

  it("is none for a harness with no mark, and the runtime carries no mark the canon does not name", () => {
    for (const id of HARNESS_IDS.filter((each) => !withMark.includes(each))) {
      expect(harnessLogoAsset(id), id).toBeUndefined();
    }
    const carried = fs.readdirSync(path.join(assets, HARNESS_LOGO_ASSET_DIR)).toSorted();
    expect(carried).toEqual(withMark.map((id) => path.basename(harnessLogoAsset(id) ?? "")).toSorted());
  });

  // The boot keeps a seeded agent's picture as it keeps a core agent's, from the file as it is.
  it.each(SEEDED_HARNESS_AGENTS.map((seed) => seed.harness))("of seeded %s is a bitmap a card is made from", (id) => {
    expect(sniffA2aPictureType(fs.readFileSync(path.join(assets, harnessLogoAsset(id) ?? "")))).not.toBeNull();
  });
});

describe("a harness's mark, read for a card", () => {
  it("is the file itself for a bitmap, with the file's digest", async () => {
    const file = fs.readFileSync(path.join(assets, harnessLogoAsset("claude") ?? ""));
    expect(await readHarnessLogoPicture("claude", assets)).toEqual({
      ok: true,
      bytes: file,
      digest: agentPictureDigest(file),
    });
  });

  it("is drawn as a bitmap for an SVG, with the digest of the file it was drawn from", async () => {
    const file = fs.readFileSync(path.join(assets, harnessLogoAsset("kimi") ?? ""));
    const logo = await readHarnessLogoPicture("kimi", assets);
    expect(logo.ok && sniffA2aPictureType(logo.bytes)?.ext).toBe(".webp");
    expect(logo.ok && logo.digest).toBe(agentPictureDigest(file));
  });

  it("is no picture for a harness with no mark, or a copy that is missing", async () => {
    expect(await readHarnessLogoPicture("pi", assets)).toEqual({ ok: false, reason: "no_mark" });
    expect(await readHarnessLogoPicture("claude", path.join(assets, "nowhere"))).toMatchObject({
      ok: false,
      reason: "unreadable",
    });
  });
});
