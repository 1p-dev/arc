import { safeAccent, safeIcon, type ConnectionManifest } from "../connection-model";

/** The provider's look: its mark, its own name and its colour, all from the catalogue. */
export type Brand = {
  label: string;
  name: string;
  icon: string | null;
  accent: string | null;
  optionIcons: Record<string, string>;
};

export function brandOf(manifest: ConnectionManifest): Brand {
  const presentation = manifest.presentation;
  const optionIcons: Record<string, string> = {};
  for (const [value, icon] of Object.entries(presentation?.optionIcons ?? {})) {
    const safe = safeIcon(icon);
    if (safe) optionIcons[value] = safe;
  }
  return {
    label: manifest.label,
    name: presentation?.brand?.trim() || manifest.label,
    icon: safeIcon(presentation?.iconUrl),
    accent: safeAccent(presentation?.accent),
    optionIcons,
  };
}

/** "Google Calendar" reads as "Calendar" on a tile already wearing Google's marks. */
export function tileLabel(label: string, brandName: string): string {
  const prefix = `${brandName} `;
  return label.startsWith(prefix) && label.length > prefix.length ? label.slice(prefix.length) : label;
}
