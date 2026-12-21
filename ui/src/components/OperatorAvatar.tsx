import { useState, type HTMLAttributes } from "react";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { cn } from "@/lib/utils";

export interface OperatorAvatarFaceProps {
  imageClassName?: string;
  initialsClassName?: string;
  /** Hide the inner img/initials from the accessibility tree when the outer circle owns `role="img"` + `aria-label`. */
  decorative?: boolean;
}

/**
 * The operator's avatar content: contact-card picture → Gravatar (when opted in) → initials.
 * Never falls back to a generated agent face. Returns the bare `<img>` or initials `<span>`
 * so callers whose wrapper carries its own circle (such as the sidebar card and account panel
 * head) keep their exact DOM shape and styling.
 */
export function OperatorAvatarFace({
  imageClassName,
  initialsClassName,
  decorative = false,
}: OperatorAvatarFaceProps) {
  const operator = useOperatorIdentity();
  const sourcesKey = `${operator.avatarUrl ?? ""}\0${operator.gravatarUrl ?? ""}`;
  const [lastKey, setLastKey] = useState(sourcesKey);
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  if (lastKey !== sourcesKey) {
    setLastKey(sourcesKey);
    if (failed.size > 0) setFailed(new Set());
  }

  const source = [operator.avatarUrl, operator.gravatarUrl].find(
    (url): url is string => typeof url === "string" && url.length > 0 && !failed.has(url),
  );

  if (source) {
    return (
      <img
        key={source}
        src={source}
        alt=""
        aria-hidden={decorative ? "true" : undefined}
        className={cn("h-full w-full object-cover", imageClassName)}
        draggable={false}
        onError={() => setFailed((before) => new Set(before).add(source))}
      />
    );
  }

  return (
    <span
      aria-hidden={decorative ? "true" : undefined}
      translate="no"
      className={cn("font-semibold leading-none", initialsClassName)}
    >
      {operator.initials}
    </span>
  );
}

export interface OperatorAvatarProps extends HTMLAttributes<HTMLSpanElement> {
  /**
   * Accessible name for the avatar across every state (picture, Gravatar, initials).
   * When provided, the circle exposes `role="img"` and `aria-label={alt}` while the inner
   * image/initials stay `aria-hidden`. Omit for decorative avatars beside a visible name.
   */
  alt?: string;
  imageClassName?: string;
  initialsClassName?: string;
}

/**
 * Shared circular operator avatar: contact-card picture → Gravatar → initials on the primary
 * tone, never a generated face.
 */
export function OperatorAvatar({
  alt,
  className,
  imageClassName,
  initialsClassName,
  ...props
}: OperatorAvatarProps) {
  const named = typeof alt === "string" && alt.length > 0;
  return (
    <span
      role={named ? "img" : undefined}
      aria-label={named ? alt : undefined}
      aria-hidden={named ? undefined : "true"}
      data-operator-avatar
      {...props}
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary text-primary-foreground [corner-shape:round]",
        className,
      )}
    >
      <OperatorAvatarFace
        imageClassName={imageClassName}
        initialsClassName={initialsClassName}
        decorative={named}
      />
    </span>
  );
}
