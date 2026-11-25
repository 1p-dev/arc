import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useOperatorGravatar, useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";

/**
 * The operator's face as the sidebar's person card draws it: the picture on their contact card, then their Gravatar
 * (only when they turned it on below), then their initials on the primary tone.
 */
function OperatorFace() {
  const operator = useOperatorIdentity();
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const source = [operator.avatarUrl, operator.gravatarUrl].find(
    (url): url is string => typeof url === "string" && url.length > 0 && !failed.has(url),
  );
  return (
    <span
      aria-hidden="true"
      data-user-face
      className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary text-primary-foreground [corner-shape:round]"
    >
      {source ? (
        <img
          src={source}
          alt=""
          className="h-full w-full object-cover"
          draggable={false}
          onError={() => setFailed((before) => new Set(before).add(source))}
        />
      ) : (
        <span translate="no" className="text-sm font-semibold leading-none">
          {operator.initials}
        </span>
      )}
    </span>
  );
}

/**
 * You: the operator as Player One shows them (their picture, name and the line under it), read from their contact
 * card, with the way to that card. Nothing is edited here: since 2026-09-23 the card in Contacts is the one place.
 * Until the card is read the row holds its shape, as a skeleton once the read has taken 300 ms.
 */
export function UserCardSection() {
  const operator = useOperatorIdentity();
  const showSkeleton = useDelayedTrue(!operator.ready, LOADER_DELAY_MS);
  return (
    <section aria-labelledby="admin-user-you" data-admin-user-you className="space-y-4">
      <SectionHeader
        headingId="admin-user-you"
        title="You"
        testId="admin-user-you-header"
        description="How you appear in chats, in the sidebar and to your connections. Your name, picture and timezone are on your contact card in Contacts, with the notes your agents read about you."
      />
      <div className={SECTION_LIST_CLASS}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-4 sm:px-5">
          {operator.ready ? (
            <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
              <OperatorFace />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">{operator.displayName}</p>
                {operator.description ? (
                  <p className="truncate text-xs text-muted-foreground">{operator.description}</p>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 basis-56 items-center gap-3" aria-busy="true" aria-label="Reading your contact card">
              {showSkeleton ? (
                <>
                  <Skeleton className="h-11 w-11 shrink-0 rounded-full [corner-shape:round]" />
                  <div className="space-y-2">
                    <Skeleton className="h-4 w-32 rounded-md" />
                    <Skeleton className="h-3 w-44 rounded-md" />
                  </div>
                </>
              ) : (
                <span className="h-11" />
              )}
            </div>
          )}
          <Button asChild variant="outline" size="sm" className={`${ADMIN_ACTION_BUTTON_CLASS} w-full sm:w-auto`}>
            <Link to={operator.cardPath} data-operator-card-link="true">
              Open your contact card
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </Button>
        </div>
        <GravatarRow />
      </div>
    </section>
  );
}

/**
 * Whether the app may show the operator's picture from gravatar.com (A-1125-41, Frank 25 Nov 2026: off by default).
 * Off, nothing is sent to Gravatar; on, each fetch sends it a hash of their email-shaped name.
 */
function GravatarRow() {
  const { on, setOn } = useOperatorGravatar();
  const operator = useOperatorIdentity();
  const [writing, setWriting] = useState(false);
  return (
    <AdminSettingRow
      title="Use my Gravatar"
      help="Shows your picture from gravatar.com when your name is your email and your card has no picture. Each time it loads, Gravatar is sent a hash of your email, so it is off unless you turn it on."
      data-operator-gravatar-row
      control={(titleId) => (
        <Switch
          checked={on}
          disabled={writing || !operator.ready}
          aria-labelledby={titleId}
          data-operator-gravatar-switch
          onCheckedChange={(next) => {
            setWriting(true);
            void setOn(next).finally(() => setWriting(false));
          }}
        />
      )}
    />
  );
}
