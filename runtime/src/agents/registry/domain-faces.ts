/**
 * The bundled pictures a new agent is first given by its domain (`create.ts`), in the avatar assets
 * (`canon/avatar-assets.ts`). A harness agent whose harness had no mark when it was made was given one of these, which
 * is how a later mark finds it (`migrations/2026-11-27-harness-agent-marks.ts`).
 */

/** Each domain's picture. */
export const DOMAIN_AVATAR: Readonly<Record<string, string>> = {
  code: "coder.webp",
  research: "researcher.webp",
  creative: "creative.webp",
  sysadmin: "sysadmin.webp",
  writing: "writer.webp",
};

/** The picture of any other domain. */
export const GENERAL_AVATAR = "general.webp";

/** The picture an agent of `domain` is first given. */
export function domainFaceAsset(domain: string): string {
  return DOMAIN_AVATAR[domain] || GENERAL_AVATAR;
}

/** Every picture a domain gives. */
export const DOMAIN_FACE_ASSETS: readonly string[] = [...new Set([...Object.values(DOMAIN_AVATAR), GENERAL_AVATAR])];
