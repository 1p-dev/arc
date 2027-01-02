import { useEffect, useState } from "react";

import { getProjectIconOption } from "@/components/projects/project-icons";
import { cn } from "@/lib/utils";
import { resolveInitialsDisplay } from "@/lib/initials-avatar";
import {
  getProjectAvatarImageUrl,
  getProjectIconAssetUrl,
  getProjectInitials,
} from "@/lib/project-avatar";
import { DEFAULT_PROJECT_ID, type Project } from "@/monitors/projects";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";

const PLAYER_ONE_MARK_URL = PLAYER_ONE_MARK_DATA_URI;

const SIZE_CLASSES = {
  sm: "h-4 w-4 rounded-[3px] text-[7px]",
  md: "h-5 w-5 rounded text-[9px]",
  header: "h-10 w-10 rounded-xl text-sm",
  /** The sidebar's project row (private-repo/1p/plans/ui-shell/, the mock's 26px round avatar). */
  panel: "h-[26px] w-[26px] rounded-full [corner-shape:round] text-[11px]",
  /** Fills PageHeader's icon chip on the project header. */
  chip: "h-[50px] w-[50px] rounded-lg text-lg",
  lg: "h-10 w-10 rounded-lg text-sm",
  xl: "h-20 w-20 rounded-2xl text-2xl",
} as const;

export function ProjectAvatar({
  project,
  size = "md",
  tone = "brand",
  className,
}: {
  project: Pick<Project, "id" | "name" | "avatar">;
  size?: keyof typeof SIZE_CLASSES;
  tone?: "brand" | "inherit";
  className?: string;
}) {
  const avatar = project.avatar ?? { kind: "default" as const };
  const avatarKey = `${avatar.kind}:${"value" in avatar ? avatar.value : ""}`;
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => setImageFailed(false), [avatarKey]);

  const baseClass = cn(
    "inline-flex shrink-0 items-center justify-center overflow-hidden",
    SIZE_CLASSES[size],
    className,
  );
  const headerGlyphClass = "h-[18px] w-[18px] shrink-0";
  // The header and panel sizes draw a glyph inside a filled box the caller
  // tones, so the glyph is smaller than the box; every other size is the glyph.
  const boxedGlyph = size === "header" || size === "panel";
  const glyphClass = size === "header"
    ? headerGlyphClass
    : size === "panel"
      ? "h-3.5 w-3.5 shrink-0"
      : baseClass;

  if (avatar.kind === "image" && !imageFailed) {
    const src = getProjectAvatarImageUrl({ ...project, avatar });
    if (src) {
      return (
        <img
          src={src}
          alt=""
          aria-hidden="true"
          loading="lazy"
          decoding="async"
          className={cn(baseClass, "object-cover")}
          onError={() => setImageFailed(true)}
        />
      );
    }
  }

  if (avatar.kind === "initials") {
    const display = resolveInitialsDisplay({
      value: avatar.value,
      seed: project.id,
      fallbackText: getProjectInitials(project.name),
    });
    return (
      <span
        aria-hidden="true"
        className={cn(
          baseClass,
          "font-semibold leading-none",
          display.className,
        )}
        style={display.style}
      >
        {display.text}
      </span>
    );
  }

  if (avatar.kind === "icon") {
    if (avatar.value.startsWith("lucide:")) {
      const Icon = getProjectIconOption(avatar.value.slice(7)).icon;
      const glyph = (
        <Icon
          className={cn(
            glyphClass,
            tone === "inherit" ? "text-current" : "text-brand-icon",
          )}
          aria-hidden="true"
        />
      );
      return boxedGlyph ? (
        <span aria-hidden="true" className={baseClass}>
          {glyph}
        </span>
      ) : glyph;
    }
    const iconUrl = getProjectIconAssetUrl(avatar.value);
    if (iconUrl) {
      const glyph = (
        <span
          aria-hidden="true"
          className={cn(
            glyphClass,
            tone === "inherit" ? "bg-current" : "bg-brand-icon",
          )}
          style={{
            WebkitMaskImage: `url("${iconUrl}")`,
            maskImage: `url("${iconUrl}")`,
            WebkitMaskPosition: "center",
            maskPosition: "center",
            WebkitMaskRepeat: "no-repeat",
            maskRepeat: "no-repeat",
            WebkitMaskSize: "contain",
            maskSize: "contain",
          }}
        />
      );
      return boxedGlyph ? (
        <span aria-hidden="true" className={baseClass}>
          {glyph}
        </span>
      ) : glyph;
    }
  }

  if (
    avatar.kind === "default" &&
    project.id === DEFAULT_PROJECT_ID &&
    !imageFailed
  ) {
    return (
      <img
        src={PLAYER_ONE_MARK_URL}
        alt=""
        aria-hidden="true"
        decoding="async"
        draggable={false}
        className={cn(baseClass, "object-contain")}
        onError={() => setImageFailed(true)}
      />
    );
  }

  const DefaultIcon = getProjectIconOption(null).icon;
  const defaultGlyph = (
    <DefaultIcon
      className={cn(
        glyphClass,
        tone === "inherit" ? "text-current" : "text-brand-icon",
      )}
      aria-hidden="true"
    />
  );
  return boxedGlyph ? (
    <span aria-hidden="true" className={baseClass}>
      {defaultGlyph}
    </span>
  ) : defaultGlyph;
}
