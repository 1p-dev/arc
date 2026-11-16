import { Loader2 } from "lucide-react";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { StateTag } from "@/components/api-keys/StateTag";
import { KEYS_META_CLASS, KEYS_ROW_CLASS } from "@/components/api-keys/page-classes";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { SEAT_KEYS_SWITCH_SENTENCE, seatKeyEndLabel, seatKeyHolderLabel, type SeatKeyView } from "@/lib/seatKeys";
import { formatAhead, fullTime, keysCount, relTime } from "./key-format";
import { KeyName, RevokeButton } from "./KeyRows";

/**
 * Admin > API keys, the agent-made seat keys: the operator's switch that lets
 * agents make them, and the list of the ones they made, each with its machine,
 * its holder and its expiry, revocable like any key. A seat key is never
 * created or reissued here: the agent has it made, and its secret is kept in
 * the agent's vault item, which the page never sees.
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
  enabled: boolean;
  toggling: boolean;
  onToggle: (enabled: boolean) => void;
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

export function SeatKeysSection({ enabled, toggling, onToggle, keys, total, query, onRevoke }: Props) {
  const count = keysCount(true, query, total, keys.length, ["seat key", "seat keys"]);
  return (
    <section aria-labelledby="seat-keys-heading" className="space-y-4" data-assist-surface="Admin › API keys › Seat keys">
      <SectionHeader
        headingId="seat-keys-heading"
        title="Seat keys made by agents"
        count={count ? <SectionCount {...count} /> : undefined}
        testId="seat-keys-header"
        description="Keys an agent has had made for a seat it holds on another machine, so a coding harness there can use your models."
      />

      <div className="flex items-start gap-3 rounded-xl bg-card px-4 py-3.5 shadow-surface sm:px-5">
        <Switch
          id="seat-keys-switch"
          className="mt-0.5"
          checked={enabled}
          disabled={toggling}
          onCheckedChange={(checked) => onToggle(checked)}
          aria-describedby="seat-keys-switch-sentence"
        />
        <div className="min-w-0 flex-1">
          <label htmlFor="seat-keys-switch" className="flex items-center gap-2 text-sm font-medium text-foreground">
            Let agents make seat keys
            {toggling && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
          </label>
          <p id="seat-keys-switch-sentence" className="mt-0.5 text-xs text-muted-foreground">
            {SEAT_KEYS_SWITCH_SENTENCE}
          </p>
        </div>
      </div>

      {total === 0 ? (
        <p className="text-sm text-muted-foreground">No agent has had a seat key made.</p>
      ) : keys.length === 0 ? (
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
