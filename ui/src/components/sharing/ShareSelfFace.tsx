import { OperatorAvatar } from "@/components/OperatorAvatar";
import { AVATAR_STACK_FACE_CLASS } from "@/lib/avatarStack";
import { cn } from "@/lib/utils";

/**
 * This installation's own row in a share's members: the operator, drawn as the
 * sidebar's person card draws them (`OperatorIdentityContext`): the picture on
 * their contact card, then their Gravatar, then their initials on the primary
 * tone. Never a generated face, and never the share colour, which marks a
 * foreign agent.
 */
export function ShareSelfFace({ className }: { className?: string }) {
  return (
    <OperatorAvatar
      data-share-self-face
      className={cn(AVATAR_STACK_FACE_CLASS, "bg-primary text-primary-foreground [corner-shape:round]", className)}
      imageClassName="rounded-full [corner-shape:round]"
      initialsClassName="text-[11px]"
    />
  );
}
