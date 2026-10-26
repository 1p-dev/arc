import { useState } from "react";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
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
  const operator = useOperatorIdentity();
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const source = [operator.avatarUrl, operator.gravatarUrl].find(
    (url): url is string => typeof url === "string" && url.length > 0 && !failed.has(url),
  );
  return (
    <span data-share-self-face className={cn(AVATAR_STACK_FACE_CLASS, "bg-primary text-primary-foreground [corner-shape:round]", className)}>
      {source ? (
        <img
          src={source}
          alt=""
          className="h-full w-full rounded-full object-cover [corner-shape:round]"
          draggable={false}
          onError={() => setFailed((before) => new Set(before).add(source))}
        />
      ) : (
        <span aria-hidden translate="no" className="text-[11px] font-semibold leading-none">
          {operator.initials}
        </span>
      )}
    </span>
  );
}
