/**
 * Who is in a share, for the owner and for a member. Each member: their face
 * in the share colour (this installation's own row: the operator's picture),
 * name and installation, when they joined and were last active, the Owner
 * badge (from `isOwner`, never from text), "Not reached yet" while the owner's
 * first roster has not reached them (finding 20), "Wakes this chat" for that
 * sender in this share (finding 11), and Remove for the owner.
 */

import { formatAge } from "@/components/session-helpers";
import { Switch } from "@/components/ui/switch";
import { SHARE_MAX_MEMBERS } from "@/lib/sharing-vocabulary";
import { ConfirmAction } from "./ConfirmAction";
import { PeerText } from "./PeerText";
import { RosterFace } from "./RosterFace";
import { ShareSection } from "./ShareSection";
import { ShareSelfFace } from "./ShareSelfFace";
import type { ShareChatWakeState } from "./share-sends-types";
import type { ShareMemberView, ShareView } from "./share-types";
import { ROSTER_FULL_LINE } from "./ShareRequestsList";
import { alwaysOnFor } from "./share-always";

function when(at: number | null, now: number): string | null {
  return at === null ? null : formatAge(Math.max(0, now - at));
}

function MemberRow({
  share,
  member,
  always,
  busy,
  now,
  onAlways,
  onRemove,
}: {
  share: ShareView;
  member: ShareMemberView;
  always: boolean;
  busy: boolean;
  now: number;
  onAlways: (member: ShareMemberView, on: boolean) => void;
  onRemove: (member: ShareMemberView) => void;
}) {
  const joined = when(member.joinedAt, now);
  const active = when(member.lastActiveAt, now);
  return (
    <li data-share-member={member.participantId} className="flex min-w-0 items-center gap-3 py-2">
      <span className="relative h-8 w-8 shrink-0" aria-hidden>
        {member.isSelf ? <ShareSelfFace /> : <RosterFace member={member} />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-1.5 text-sm">
          <PeerText value={member.displayName || member.agentName} className="min-w-0 font-medium text-foreground" />
          {member.isOwner ? (
            <span data-share-owner-badge className="shrink-0 rounded-md bg-muted px-1.5 text-[10px] leading-4 text-muted-foreground">
              Owner
            </span>
          ) : null}
          {member.isSelf ? <span className="shrink-0 text-xs text-muted-foreground">(this instance)</span> : null}
        </p>
        <p className="min-w-0 truncate text-xs text-muted-foreground">
          on <PeerText value={member.installation} clip={false} />
          {joined ? `, joined ${joined}` : ""}
          {active ? `, active ${active}` : ""}
        </p>
        {share.role === "owner" && !member.reached ? (
          <p data-share-not-reached className="text-xs text-muted-foreground">
            Not reached yet
          </p>
        ) : null}
      </div>
      {member.isSelf ? null : (
        <div className="flex shrink-0 flex-col items-end gap-1">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            Wakes this chat
            <Switch
              aria-label={`${member.displayName} wakes this chat`}
              checked={always}
              disabled={busy || !member.senderKey}
              onCheckedChange={(on) => onAlways(member, on)}
            />
          </label>
          {share.role === "owner" && !member.isOwner ? (
            <ConfirmAction
              label="Remove"
              title={<>Remove <PeerText value={member.displayName} /> from the share?</>}
              description="Their instance is told, and they stop receiving anything from this share."
              confirmLabel="Remove"
              tone="quiet"
              disabled={busy}
              onConfirm={() => onRemove(member)}
            />
          ) : null}
        </div>
      )}
    </li>
  );
}

export function ShareRosterList({
  share,
  wake,
  busy,
  onAlways,
  onRemove,
}: {
  share: ShareView;
  wake: ShareChatWakeState;
  busy: boolean;
  onAlways: (member: ShareMemberView, on: boolean) => void;
  onRemove: (member: ShareMemberView) => void;
}) {
  const now = Date.now();
  return (
    <ShareSection title="Members" aria-label="Members">
      {share.members.length >= SHARE_MAX_MEMBERS ? (
        <p data-share-roster-full className="text-xs text-muted-foreground">
          {ROSTER_FULL_LINE}
        </p>
      ) : null}
      <ul className="min-w-0 divide-y divide-border">
        {share.members.map((member) => (
          <MemberRow
            key={member.participantId}
            share={share}
            member={member}
            always={alwaysOnFor(wake, share.shareId, member.senderKey)}
            busy={busy}
            now={now}
            onAlways={onAlways}
            onRemove={onRemove}
          />
        ))}
      </ul>
    </ShareSection>
  );
}
