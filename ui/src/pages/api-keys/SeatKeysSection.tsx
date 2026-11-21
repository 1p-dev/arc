import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { StateTag } from "@/components/api-keys/StateTag";
import { KEYS_META_CLASS, KEYS_ROW_CLASS } from "@/components/api-keys/page-classes";
import { cn } from "@/lib/utils";
import { SEAT_KEYS_RETIRED_SENTENCE, seatKeyEndLabel, seatKeyHolderLabel, type SeatKeyView } from "@/lib/seatKeys";
import { formatAhead, fullTime, keysCount, relTime } from "./key-format";
import { KeyName, RevokeButton } from "./KeyRows";

/**
 * Admin > API keys, the machine seat keys an older build let agents make, for
 * a coding harness on another machine. That route is gone: the runtime ends
 * every one at its next sweep after the upgrade, and each stays listed for a
 * day after it ended, with its machine, its holder and why it ended. The
 * section shows only while there is one to list. A seat key is never created
 * or reissued here.
 */

export type SeatKeyRow = {
  id: string;
  name: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  seat: SeatKeyView;
};

type Props = {
  /** The seat keys the header filter lets through. */
  keys: SeatKeyRow[];
  /** Every seat key, for the count. */
  total: number;
  query: string;
  onRevoke: (key: SeatKeyRow) => void;
};

function isLive(key: SeatKeyRow): boolean {
  return (
    key.revokedAt === null &&
    key.seat.endedAt === undefined &&
    (key.expiresAt === null || key.expiresAt > Date.now())
  );
}

function SeatKeyItem({ seatKey: key, onRevoke }: { seatKey: SeatKeyRow; onRevoke: () => void }) {
  const live = isLive(key);
  const ended = key.revokedAt !== null || key.seat.endedAt !== undefined;
  return (
    <article
      data-seat-key-id={key.id}
      className={cn(KEYS_ROW_CLASS, "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,1fr)_6rem]")}
    >
      <div className="min-w-0 space-y-1">
        <KeyName
          live={live}
          tag={
            live ? null : (
              <StateTag>
                {/* The reasons are lower case for use mid-sentence; a tag starts with a capital. */}
                <span className="inline-block first-letter:uppercase">
                  {ended ? seatKeyEndLabel(key.seat.endReason ?? (key.revokedAt ? "revoked" : undefined)) : "expired"}
                </span>
              </StateTag>
            )
          }
        >
          {key.seat.machine}
        </KeyName>
        <p className={KEYS_META_CLASS}>
          <span title={key.seat.sessionKey}>{seatKeyHolderLabel(key.seat)}</span>
          {key.seat.division ? <span>division {key.seat.division}</span> : null}
          {key.seat.task ? <span>task {key.seat.task}</span> : null}
          <span title={fullTime(key.createdAt)}>made {relTime(key.createdAt)}</span>
          {key.expiresAt !== null && live ? (
            <span title={fullTime(key.expiresAt)}>expires {formatAhead(key.expiresAt)}</span>
          ) : null}
          {key.lastUsedAt !== null ? <span title={fullTime(key.lastUsedAt)}>last used {relTime(key.lastUsedAt)}</span> : null}
        </p>
      </div>
      <div className="flex justify-end">
        {live ? <RevokeButton label={`Revoke the seat key for ${key.seat.machine}`} onClick={onRevoke} /> : null}
      </div>
    </article>
  );
}

export function SeatKeysSection({ keys, total, query, onRevoke }: Props) {
  const count = keysCount(true, query, total, keys.length, ["seat key", "seat keys"]);
  if (total === 0) {
    return null;
  }
  return (
    <section aria-labelledby="seat-keys-heading" className="space-y-4" data-assist-surface="Admin › API keys › Seat keys">
      <SectionHeader
        headingId="seat-keys-heading"
        title="Seat keys made by agents"
        count={count ? <SectionCount {...count} /> : undefined}
        testId="seat-keys-header"
        description={SEAT_KEYS_RETIRED_SENTENCE}
      />

      {keys.length === 0 ? (
        <p className="text-sm text-muted-foreground">No seat key matches &ldquo;{query}&rdquo;.</p>
      ) : (
        <div className={SECTION_LIST_CLASS}>
          {keys.map((key) => (
            <SeatKeyItem key={key.id} seatKey={key} onRevoke={() => onRevoke(key)} />
          ))}
        </div>
      )}
    </section>
  );
}
