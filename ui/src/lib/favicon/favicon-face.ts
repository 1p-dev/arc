import { getAgentAvatarFallback, getAgentAvatarUrl, getAgentInitial } from "@/lib/agentAvatar";
import { APP_ICON_BACKGROUND, APP_ICON_FOREGROUND } from "@/lib/generate-icon";
import { resolveInitialsDisplay } from "@/lib/initials-avatar";
import {
  getInitialsColors,
  getProjectAvatarImageUrl,
  getProjectIconAssetUrl,
  getProjectInitials,
} from "@/lib/project-avatar";
import type { FaviconSubject } from "./favicon-subject";

/**
 * How the tab icon draws a subject: the same face the sidebar and the chat
 * draw, as a round badge.
 *
 * - `picture`: an agent's picture, then the face the UI swaps in when it
 *   fails (`handleAvatarError`), or a project's uploaded image.
 * - `glyph`: a project's icon, light on the primary, as the sidebar's project
 *   row draws it. `lucide` names one of the bundled icons; `url` is an icon
 *   this instance serves.
 *
 * Every face carries its initials badge, which is what the tab shows when
 * nothing else can be drawn: a picture that fails to load or would taint the
 * canvas, or an icon that will not render.
 */
export type FaviconInitials = { text: string; fill: string; ink: string };

export type FaviconLead =
  | { kind: "picture"; urls: string[] }
  | { kind: "glyph"; lucide?: string; url?: string; fill: string; ink: string };

export type FaviconFace = { lead: FaviconLead | null; initials: FaviconInitials };

function initials(text: string, seed: string): FaviconInitials {
  const { fill, ink } = getInitialsColors(seed);
  return { text, fill, ink };
}

export function faviconFace(subject: FaviconSubject): FaviconFace {
  if (subject.kind === "agent") {
    const { agent } = subject;
    const urls = [...new Set([getAgentAvatarUrl(agent), getAgentAvatarFallback(agent)].filter(Boolean))];
    return {
      lead: urls.length > 0 ? { kind: "picture", urls } : null,
      initials: initials(getAgentInitial(agent), agent.id),
    };
  }

  const { project } = subject;
  const avatar = project.avatar;
  const resolvedInitials = resolveInitialsDisplay({
    value: avatar.kind === "initials" ? avatar.value : undefined,
    seed: project.id,
    fallbackText: getProjectInitials(project.name),
  });
  const badge: FaviconInitials = {
    text: resolvedInitials.text,
    fill: resolvedInitials.fill,
    ink: resolvedInitials.ink,
  };
  if (avatar.kind === "image") {
    const url = getProjectAvatarImageUrl({ id: project.id, avatar });
    return { lead: url ? { kind: "picture", urls: [url] } : null, initials: badge };
  }
  if (avatar.kind === "icon") {
    const glyph = { fill: APP_ICON_BACKGROUND, ink: APP_ICON_FOREGROUND };
    if (avatar.value.startsWith("lucide:")) {
      return { lead: { kind: "glyph", lucide: avatar.value.slice("lucide:".length), ...glyph }, initials: badge };
    }
    const url = getProjectIconAssetUrl(avatar.value);
    return { lead: url ? { kind: "glyph", url, ...glyph } : null, initials: badge };
  }
  return { lead: null, initials: badge };
}

/** One string per distinct drawing, for the cache and to skip a redraw. */
export function faviconFaceKey(face: FaviconFace): string {
  return JSON.stringify(face);
}
