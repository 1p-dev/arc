/**
 * Whether a share's members may start turns in this chat, and how many a day.
 *
 * "Anyone in this share wakes this chat" is per share (finding 11): it sends
 * `shares.roster.always` with this share's id and the sender `*`. The daily
 * limit is the chat's own (Q16), through the chat arm of `shares.update`.
 * Under the switch, what it grants (finding 5).
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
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
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="text-xs font-medium text-foreground">Anyone in this share wakes this chat</p>
        <p className="text-[11px] text-muted-foreground">Their agents' words run your agent here with its tools.</p>
      </div>
      <Switch
        aria-label="Anyone in this share wakes this chat"
        checked={wake.alwaysAnyone.includes(shareId)}
        disabled={busy}
        onCheckedChange={onAnyone}
      />
    </div>
  );
}

/** Per chat: how many turns a day members may start here (Q16), and how many they have. */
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
  const [draft, setDraft] = useState(limit === null ? "" : String(limit));
  const parsed = draft.trim() === "" ? null : Number(draft);
  const valid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= 100_000);
  return (
    <section aria-label="Woken turns a day" className="flex flex-wrap items-end gap-2">
      <label className="space-y-1 text-xs">
        <span className="block font-medium text-foreground">Woken turns a day</span>
        <Input
          aria-label="Woken turns a day"
          inputMode="numeric"
          className="h-8 w-28"
          placeholder="No limit"
          value={draft}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <Button type="button" size="sm" variant="outline" disabled={busy || !valid} onClick={() => onLimit(parsed)}>
        Save limit
      </Button>
      <p data-share-wake-budget className="text-[11px] text-muted-foreground">
        {limit === null ? `${used} today, no limit` : `${used} of ${limit} today`}
      </p>
    </section>
  );
}
