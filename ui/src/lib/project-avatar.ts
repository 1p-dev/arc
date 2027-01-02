import type { Project } from "@/monitors/projects";
import {
  AUTO_INITIALS_PALETTE_COUNT,
  INITIALS_PALETTE,
  getInitialsColors,
  type InitialsColors,
} from "@/lib/initials-avatar";

export { AUTO_INITIALS_PALETTE_COUNT, INITIALS_PALETTE, getInitialsColors, type InitialsColors };

let gatewayBaseUrl = "";

export function setProjectAvatarBaseUrl(url: string): void {
  gatewayBaseUrl = url ? url.replace(/\/+$/, "") : "";
}

function gatewayAssetUrl(path: string): string {
  return gatewayBaseUrl ? `${gatewayBaseUrl}${path}` : path;
}

export function getProjectAvatarImageUrl(
  project: Pick<Project, "id" | "avatar">,
): string | null {
  if (project.avatar.kind !== "image") return null;
  return gatewayAssetUrl(
    `/__avatars__/projects/${encodeURIComponent(project.id)}.webp?v=${encodeURIComponent(project.avatar.value)}`,
  );
}

/** The image of a chat's picture, by the name its row carries. A new image has a new name. */
export function getChatPictureImageUrl(name: string): string {
  return gatewayAssetUrl(`/__avatars__/chats/${encodeURIComponent(name)}.webp`);
}

export function getProjectIconAssetUrl(iconRef: string): string | null {
  const match = /^(mdi|ph|tabler):([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(iconRef);
  if (!match) return null;
  return gatewayAssetUrl(`/__avatars__/project-icons/${match[1]}/${match[2]}.svg`);
}

export function getProjectInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toLocaleUpperCase();
  return `${words[0]![0] ?? ""}${words.at(-1)![0] ?? ""}`.toLocaleUpperCase();
}

export function getProjectInitialsColor(seed: string): string {
  return getInitialsColors(seed).className;
}
