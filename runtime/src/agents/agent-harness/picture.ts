/**
 * A harness agent's own picture (Frank, 21 Nov 2026: "it should just be a
 * regular avatar - make an avatar from the template avatar (the logo) as
 * normal - so each has their own and can be changed").
 *
 * Its first picture is drawn from its harness's mark (`picture-draw.ts`: the
 * mark centred on its harness's tint, `avatarTint` in the definition) and put
 * on its contact card the way any agent's first picture is
 * (`flowdown/runtime/agent-card-picture.ts`): re-encoded, under the card's own
 * key, as the platform's choice, so the operator or an agent (the Agent page,
 * `avatar_set`) can change it, and a picture the operator chose is never
 * replaced. It is given at creation (`registry/create.ts`, in place of the
 * domain face an ordinary agent gets), to the seeded `claude` and `codex` on
 * every boot the way a core agent follows its built-in asset
 * (`syncHarnessAgentPicture`, from `registry/provision.ts`), and once to the
 * harness agents an instance had before this build
 * (`migrations/2026-11-21-harness-agent-pictures.ts`). A harness with no SVG
 * mark (Gemini CLI's is a small bitmap; OpenCode and Pi have none) gives its
 * agents the face any new agent gets.
 *
 * THE MARKS ARE THE UI'S. The canon names each harness's mark by the path the
 * UI serves it at (`canon/harnesses`, `logo`), from `ui/public`. The runtime
 * ships without the UI, so it carries a copy of each SVG mark among its avatar
 * assets (`assets/avatars/harnesses/`, under the same file name), pinned to the
 * UI's file byte for byte by `picture.test.ts`.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveAvatarAssetsDir } from "../../canon/avatar-assets.js";
import { harnessDefinition, type HarnessId } from "../../canon/harnesses/index.js";
import {
  agentCardPictureDigestOf,
  agentPictureDigest,
  readAgentCardName,
} from "../../flowdown/runtime/agent-card-names.js";
import {
  type BuiltinAgentPictureOutcome,
  syncBuiltinAgentCardPicture,
} from "../../flowdown/runtime/agent-card-picture.js";
import { getContact } from "../../flowdown/runtime/contacts.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { drawHarnessPicture, HARNESS_MARK_EDGE, HARNESS_PICTURE_EDGE } from "./picture-draw.js";

/** The folder of the harnesses' marks, inside the avatar assets (`canon/avatar-assets.ts`). */
export const HARNESS_LOGO_ASSET_DIR = "harnesses";

/** Where the runtime's copy of the harness's mark is, relative to the avatar assets, or undefined when it has no SVG mark and tint. */
export function harnessLogoAsset(harness: HarnessId): string | undefined {
  const { logo, avatarTint } = harnessDefinition(harness);
  if (!logo || !avatarTint || path.extname(logo).toLowerCase() !== ".svg") {
    return undefined;
  }
  return path.join(HARNESS_LOGO_ASSET_DIR, path.posix.basename(logo));
}

export type HarnessPictureSource =
  | { ok: true; mark: Buffer; tint: string; digest: string }
  | { ok: false; reason: "no_mark" | "unreadable"; detail?: string };

/**
 * The harness's mark and tint, and the digest a card records for a picture
 * drawn from them: of the mark, the tint and the layout, so a change to any of
 * them draws a seeded agent's picture again. Cheap: nothing is drawn.
 */
export async function readHarnessPictureSource(
  harness: HarnessId,
  assetsDir: string = resolveAvatarAssetsDir(),
): Promise<HarnessPictureSource> {
  const asset = harnessLogoAsset(harness);
  const tint = harnessDefinition(harness).avatarTint;
  if (!asset || !tint) {
    return { ok: false, reason: "no_mark" };
  }
  let mark: Buffer;
  try {
    mark = await fs.readFile(path.join(assetsDir, asset));
  } catch (error) {
    return { ok: false, reason: "unreadable", detail: formatErrorMessage(error).slice(0, 120) };
  }
  const layout = Buffer.from(`\n${tint}\n${HARNESS_PICTURE_EDGE}/${HARNESS_MARK_EDGE}`, "utf8");
  return { ok: true, mark, tint, digest: agentPictureDigest(Buffer.concat([mark, layout])) };
}

export type HarnessLogoPicture =
  | { ok: true; bytes: Buffer; digest: string }
  | { ok: false; reason: "no_mark" | "unreadable" | "not_an_image"; detail?: string };

/** The harness's picture drawn, ready for a card (`setAgentCardPicture`), with the digest the card records. */
export async function composeHarnessPicture(
  harness: HarnessId,
  assetsDir: string = resolveAvatarAssetsDir(),
): Promise<HarnessLogoPicture> {
  const source = await readHarnessPictureSource(harness, assetsDir);
  if (!source.ok) {
    return source;
  }
  const bytes = await drawHarnessPicture(source.mark, source.tint);
  return bytes ? { ok: true, bytes, digest: source.digest } : { ok: false, reason: "not_an_image" };
}

export type HarnessAgentPictureOutcome = BuiltinAgentPictureOutcome | "no_mark" | "unreadable";

/**
 * A seeded agent's picture, every boot, as a core agent's follows its asset
 * (`syncBuiltinAgentCardPicture`): drawn only when its card does not hold the
 * one this source makes, and never over a picture the operator chose.
 */
export async function syncHarnessAgentPicture(
  agentId: string,
  harness: HarnessId,
  assetsDir: string,
): Promise<HarnessAgentPictureOutcome> {
  const source = await readHarnessPictureSource(harness, assetsDir);
  if (!source.ok) {
    return source.reason;
  }
  const card = readAgentCardName(agentId);
  if (card && agentCardPictureDigestOf(getContact(card.contactId)?.metadata) === source.digest) {
    return "unchanged";
  }
  const bytes = await drawHarnessPicture(source.mark, source.tint);
  if (!bytes) {
    return "refused";
  }
  return await syncBuiltinAgentCardPicture({ agentId, asset: bytes, digest: source.digest });
}
