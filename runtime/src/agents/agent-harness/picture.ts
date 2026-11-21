/**
 * A harness agent's own picture (Frank, 21 Nov 2026: "it should just be a
 * regular avatar - make an avatar from the template avatar (the logo) as
 * normal - so each has their own and can be changed").
 *
 * Its first picture is made from its harness's logo and put on its contact
 * card the way any agent's first picture is (`flowdown/runtime/agent-card-picture.ts`):
 * re-encoded, under the card's own key, as the platform's choice, so the
 * operator or an agent (the Agent page, `avatar_set`) can change it, and a
 * picture the operator chose is never replaced. It is given at creation
 * (`registry/create.ts`, in place of the domain face an ordinary agent gets),
 * to the seeded `claude` and `codex` on every boot the way a core agent follows
 * its built-in asset (`registry/provision.ts`), and once to the harness agents
 * an instance had before this build (`migrations/2026-11-21-harness-agent-pictures.ts`).
 * A harness with no logo (OpenCode, Pi) gives its agents the face any new
 * agent gets.
 *
 * THE MARKS ARE THE UI'S. The canon names each harness's logo by the path the
 * UI serves it at (`canon/harnesses`, `logo`), from `ui/public`. The runtime
 * ships without the UI, so it carries a copy of each among its avatar assets
 * (`assets/avatars/harnesses/`, under the same file name), pinned to the UI's
 * file byte for byte by `picture.test.ts`.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveAvatarAssetsDir } from "../../canon/avatar-assets.js";
import { harnessDefinition, type HarnessId } from "../../canon/harnesses/index.js";
import { agentPictureDigest } from "../../flowdown/runtime/agent-card-names.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { normaliseAvatarImage } from "../avatar-upload.js";

/** The folder of the harnesses' marks, inside the avatar assets (`canon/avatar-assets.ts`). */
export const HARNESS_LOGO_ASSET_DIR = "harnesses";

/** Where the runtime's copy of the harness's mark is, relative to the avatar assets, or undefined when it has none. */
export function harnessLogoAsset(harness: HarnessId): string | undefined {
  const logo = harnessDefinition(harness).logo;
  return logo ? path.join(HARNESS_LOGO_ASSET_DIR, path.posix.basename(logo)) : undefined;
}

export type HarnessLogoPicture =
  | { ok: true; bytes: Buffer; digest: string }
  | { ok: false; reason: "no_mark" | "unreadable" | "not_an_image"; detail?: string };

/**
 * The harness's mark ready for a card (`setAgentCardPicture`): a bitmap as
 * the file holds it, an SVG (Kimi Code's) drawn as one the way any SVG
 * picture is (`normaliseAvatarImage`), with the digest of the file it was
 * made from, which a boot compares as it does a core agent's asset's.
 */
export async function readHarnessLogoPicture(
  harness: HarnessId,
  assetsDir: string = resolveAvatarAssetsDir(),
): Promise<HarnessLogoPicture> {
  const asset = harnessLogoAsset(harness);
  if (!asset) {
    return { ok: false, reason: "no_mark" };
  }
  let file: Buffer;
  try {
    file = await fs.readFile(path.join(assetsDir, asset));
  } catch (error) {
    return { ok: false, reason: "unreadable", detail: formatErrorMessage(error).slice(0, 120) };
  }
  const digest = agentPictureDigest(file);
  if (path.extname(asset).toLowerCase() !== ".svg") {
    return { ok: true, bytes: file, digest };
  }
  const drawn = await normaliseAvatarImage(file);
  return drawn.ok ? { ok: true, bytes: drawn.webp, digest } : { ok: false, reason: "not_an_image" };
}
