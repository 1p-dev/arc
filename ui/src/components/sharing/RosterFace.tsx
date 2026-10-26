import { AVATAR_STACK_ACTIVE_CLASS, AVATAR_STACK_FACE_CLASS } from "@/lib/avatarStack";
import { cn } from "@/lib/utils";
import { shareMemberFaceUrl } from "./share-face";

/**
 * A share member's face: the strip's face chrome with the share colour as its
 * border (D26), and while their agent is working the activity ring in the share
 * colour. The colour is never the only cue: the sr-only text says "foreign
 * agent, in a share" and, when it is, "working".
 */
export function RosterFace({
  member,
  className,
}: {
  member: { participantId: string; displayName: string; avatarUrl: string | null; presence: "running" | "idle" | null };
  className?: string;
}) {
  const running = member.presence === "running";
  return (
    <span
      data-share-face={member.participantId}
      className={cn(AVATAR_STACK_FACE_CLASS, "border-[hsl(var(--share))]", running && AVATAR_STACK_ACTIVE_CLASS, className)}
    >
      {running ? <span aria-hidden className="avatar-activity-ring avatar-activity-ring-share" /> : null}
      <img src={shareMemberFaceUrl(member)} alt="" className="h-full w-full rounded-full object-cover" draggable={false} />
      <span className="sr-only">
        , foreign agent, in a share{running ? ", working" : ""}
      </span>
    </span>
  );
}
