import type { Project } from "@/monitors/projects";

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

/**
 * The initials badge's colours, one entry per seed bucket: the classes the
 * page draws it with, and the light pair as hexes for the tab icon's canvas,
 * which sits outside the page's CSS (lib/favicon/favicon-face.ts). The hexes
 * are Tailwind's own; `project-avatar.test.tsx` fails when they drift.
 */
export const INITIALS_PALETTE = [
  { className: "bg-indigo-100 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-200", fill: "#e0e7ff", ink: "#4338ca" },
  { className: "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-200", fill: "#ede9fe", ink: "#6d28d9" },
  { className: "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-200", fill: "#e0f2fe", ink: "#0369a1" },
  { className: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-200", fill: "#d1fae5", ink: "#047857" },
  { className: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-200", fill: "#fef3c7", ink: "#b45309" },
  { className: "bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-200", fill: "#ffe4e6", ink: "#be123c" },
] as const;

export type InitialsColors = (typeof INITIALS_PALETTE)[number];

/** The badge colours for a seed: stable, so a project keeps its colour. */
export function getInitialsColors(seed: string): InitialsColors {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return INITIALS_PALETTE[hash % INITIALS_PALETTE.length]!;
}

export function getProjectInitialsColor(seed: string): string {
  return getInitialsColors(seed).className;
}
