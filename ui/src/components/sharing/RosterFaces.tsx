/**
 * The share members in the chat's faces row (D25, D26): one face per member of
 * each live share in this chat, in the share colour, beside the team. Faces
 * only: roster members are not session participants (Q10). Hover shows a
 * read-only tooltip; a click opens a popup and never a chat, with the one
 * thing a person can press there: Always for that sender on that share
 * (finding 11), and the line saying what it grants (finding 5).
 */

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { formatAge } from "@/components/session-helpers";
import { setShareAlways } from "@/gateway/sharesApi";
import { AVATAR_STACK_BUTTON_CLASS } from "@/lib/avatarStack";
import { cn } from "@/lib/utils";
import { ForeignAgentLabel } from "./ForeignAgentLabel";
import { PeerText } from "./PeerText";
import { RosterFace } from "./RosterFace";
import { alwaysOnFor } from "./share-always";
import type { ShareChatWakeState } from "./share-sends-types";
import { useChatShares, type ChatShareMember } from "./useChatShares";
import { useShareAction } from "./useShareAction";

const FACE_BUTTON_CLASS = `${AVATAR_STACK_BUTTON_CLASS} z-40 hover:z-50 focus-visible:z-50 data-[state=open]:z-50`;

function FacePopup({
  sessionKey,
  member,
  wake,
  multipleShares,
}: {
  sessionKey: string;
  member: ChatShareMember;
  wake: ShareChatWakeState;
  multipleShares: boolean;
}) {
  const action = useShareAction(sessionKey);
  const always = alwaysOnFor(wake, member.shareId, member.senderKey);
  const now = Date.now();
  const name = member.displayName || member.agentName;
  const setAlways = (on: boolean) =>
    void action.run((gw) => setShareAlways(gw, { sessionKey, shareId: member.shareId, senderKey: member.senderKey, on }));
  return (
    <div data-share-face-popup={member.participantId} className="w-64 space-y-1.5 text-xs">
      <p className="min-w-0 text-sm text-foreground">
        <PeerText value={name} className="font-medium" />, on <PeerText value={member.installation} />
      </p>
      <div className="flex flex-wrap items-center gap-1">
        <ForeignAgentLabel />
        {member.isOwner ? <span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">Owner</span> : null}
      </div>
      {multipleShares ? (
        <p className="text-muted-foreground">
          In <PeerText value={member.shareName} />
        </p>
      ) : null}
      <p className="text-muted-foreground">
        {member.joinedAt !== null ? `Joined ${formatAge(Math.max(0, now - member.joinedAt))}` : null}
        {member.lastActiveAt !== null ? `, active ${formatAge(Math.max(0, now - member.lastActiveAt))}` : null}
      </p>
      <div className="flex items-center justify-between gap-2 pt-1">
        <span className="text-foreground">Wakes this chat: {always ? "on" : "off"}</span>
        {always ? (
          <Button type="button" size="sm" variant="outline" disabled={action.busy} onClick={() => setAlways(false)}>
            Turn off
          </Button>
        ) : (
          <Button type="button" size="sm" variant="outline" disabled={action.busy || !member.senderKey} onClick={() => setAlways(true)}>
            Always wake for <PeerText value={name} />
          </Button>
        )}
      </div>
      <p className="text-[11px] text-muted-foreground">
        <PeerText value={name} />'s agent's words run your agent here with its tools.
      </p>
      {action.failure ? (
        <p role="alert" className="text-[11px] text-destructive">
          {action.failure.sentence}
        </p>
      ) : null}
    </div>
  );
}

export function RosterFaces({
  sessionKey,
  className,
  onTooltipOpen,
}: {
  sessionKey: string;
  className?: string;
  onTooltipOpen?: () => void;
}) {
  const chat = useChatShares(sessionKey);
  if (chat.members.length === 0) return null;
  const multipleShares = new Set(chat.members.map((member) => member.shareId)).size > 1;
  return (
    <div data-share-roster-faces className={cn("flex flex-row-reverse items-center -space-x-2 space-x-reverse", className)}>
      {chat.members.map((member) => (
        <Popover key={`${member.shareId}:${member.participantId}`}>
          <Tooltip onOpenChange={(next) => next && onTooltipOpen?.()}>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <button type="button" className={FACE_BUTTON_CLASS} aria-label={`${member.displayName || member.agentName}, foreign agent`}>
                  <RosterFace member={member} />
                </button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="top" arrow className="p-2 text-xs">
              <PeerText value={member.displayName || member.agentName} className="font-medium" />, on{" "}
              <PeerText value={member.installation} />
            </TooltipContent>
          </Tooltip>
          <PopoverContent side="top" className="p-3">
            <FacePopup sessionKey={sessionKey} member={member} wake={chat.wake} multipleShares={multipleShares} />
          </PopoverContent>
        </Popover>
      ))}
    </div>
  );
}
