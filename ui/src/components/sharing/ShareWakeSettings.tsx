/**
 * Whether a share's members may start turns in this chat, and how many a day.
 *
 * "Anyone in this share wakes this chat" is per share (finding 11): it sends
 * `shares.roster.always` with this share's id and the sender `*`. The daily
 * limit is the chat's own (Q16), through the chat arm of `shares.update`.
 * Under the switch, what it grants (finding 5).
 */

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { SHARE_SMALL_BUTTON, ShareSettingRow } from "./ShareSection";
import type { ShareChatWakeState } from "./share-sends-types";

/** Per share: anyone in it may start turns in this chat (finding 11). */
export function ShareAnyoneWakes({
  shareId,
  wake,
  busy,
  onAnyone,
}: {
  shareId: string;
  wake: ShareChatWakeState;
  busy: boolean;
  onAnyone: (on: boolean) => void;
}) {
  return (
    <ShareSettingRow
      title="Anyone in this share wakes this chat"
      description="Their agents' words run your agent here with its tools."
      control={
        <Switch
          aria-label="Anyone in this share wakes this chat"
          checked={wake.alwaysAnyone.includes(shareId)}
          disabled={busy}
          onCheckedChange={onAnyone}
        />
      }
    />
  );
}

/**
 * Per chat: how many turns a day members may start here (Q16), and how many
 * they have, as one compact settings row: the label with the count under it,
 * the number and Save at the right.
 */
export function ChatWakeLimit({
  wake,
  busy,
  onLimit,
}: {
  wake: ShareChatWakeState;
  busy: boolean;
  onLimit: (limit: number | null) => void;
}) {
  const { used, limit } = wake.budget;
  const id = useId();
  const [draft, setDraft] = useState(limit === null ? "" : String(limit));
  const parsed = draft.trim() === "" ? null : Number(draft);
  const valid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= 100_000);
  return (
    <section aria-label="Woken turns a day" className="min-w-0">
      <ShareSettingRow
        title={<label htmlFor={id}>Woken turns a day</label>}
        description={
          <span data-share-wake-budget className="tabular-nums">
            {limit === null ? `${used} today, no limit` : `${used} of ${limit} today`}
          </span>
        }
        control={
          <>
            <Input
              id={id}
              aria-label="Woken turns a day"
              inputMode="numeric"
              className="h-8 w-20 rounded-lg px-2.5 text-sm tabular-nums"
              placeholder="No limit"
              value={draft}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label="Save limit"
              className={SHARE_SMALL_BUTTON}
              disabled={busy || !valid}
              onClick={() => onLimit(parsed)}
            >
              Save
            </Button>
          </>
        }
      />
    </section>
  );
}
