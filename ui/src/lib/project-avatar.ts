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

const INITIALS_COLORS = [
  "bg-indigo-100 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-200",
  "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-200",
  "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-200",
  "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-200",
  "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-200",
  "bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-200",
] as const;

export function getProjectInitialsColor(seed: string): string {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return INITIALS_COLORS[hash % INITIALS_COLORS.length]!;
}
