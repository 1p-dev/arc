import { useState } from "react";
import { AVATAR_STACK_ACTIVE_CLASS, AVATAR_STACK_FACE_CLASS } from "@/lib/avatarStack";
import { cn } from "@/lib/utils";
import { shareInitials, shareMemberPictureUrl } from "./share-face";

/** The house initials face: the person's initials on the face's own muted tone. */
export function InitialsFace({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      translate="no"
      className={cn(
        "flex h-full w-full items-center justify-center rounded-full text-[11px] font-semibold leading-none text-foreground [corner-shape:round]",
        className,
      )}
    >
      {shareInitials(name)}
    </span>
  );
}

/**
 * A share member's face: the strip's face chrome with the share colour as its
 * border (D26), and while their agent is working the activity ring in the share
 * colour. The picture is the one the runtime serves for them under a local
 * path; without one, or when it fails to load, their initials. The colour is
 * never the only cue: the sr-only text says "foreign agent, in a share" and,
 * when it is, "working".
 */
export function RosterFace({
  member,
  className,
}: {
  member: { participantId: string; displayName: string; avatarUrl: string | null; presence: "running" | "idle" | null };
  className?: string;
}) {
  const running = member.presence === "running";
  const picture = shareMemberPictureUrl(member);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span
      data-share-face={member.participantId}
      // Circles stay circles: the global squircle would square a full radius off (ui-surfaces).
      className={cn(AVATAR_STACK_FACE_CLASS, "border-[hsl(var(--share))] [corner-shape:round]", running && AVATAR_STACK_ACTIVE_CLASS, className)}
    >
      {running ? <span aria-hidden className="avatar-activity-ring avatar-activity-ring-share" /> : null}
      {picture !== null && failed !== picture ? (
        <img
          src={picture}
          alt=""
          className="h-full w-full rounded-full object-cover [corner-shape:round]"
          draggable={false}
          onError={() => setFailed(picture)}
        />
      ) : (
        <InitialsFace name={member.displayName} />
      )}
      <span className="sr-only">
        , foreign agent, in a share{running ? ", working" : ""}
      </span>
    </span>
  );
}
