import { useState } from "react";
import type { ChatSettingsPageProps } from "../contract";
import { AddPinnedItem } from "./AddPinnedItem";
import { PinnedIntro } from "./PinnedIntro";
import type { PinnedTrigger } from "./pins-answer";
import { addedStatus } from "./pinned-words";
import { usePinnedItems } from "./usePinnedItems";

/**
 * Pinned items › Add: adding a file from the chat's workspace or a short text (`AddPinnedItem`), with the total
 * against the limit over it and a line under it that says what an add did. It reads the chat's pinned items itself
 * (the limits, what the chat may take, how many it holds), since pages share no state; the list is the section's
 * other page, which reads them again when it opens. A read-only chat has no Add (`pinned-section.ts`).
 */
export default function AddPinnedItemPage({ sessionKey, readOnly }: ChatSettingsPageProps) {
  const { load, busy, retry, add } = usePinnedItems(sessionKey);
  const [status, setStatus] = useState<string | null>(null);

  const onAdd = async (kind: "file" | "text", value: string, triggers?: readonly PinnedTrigger[]) => {
    setStatus(null);
    const answer = await add(kind, value, triggers);
    if (answer.ok === true) setStatus(addedStatus(kind, answer.alreadyPinned));
    return answer;
  };

  return (
    <div data-pinned-add-page>
      <PinnedIntro load={load} readOnly={readOnly} retry={retry}>
        {(list) => (
          <>
            <AddPinnedItem
              place={list}
              counted={list.items.filter((item) => item.kind !== "tool").length}
              busy={busy}
              onAdd={onAdd}
            />
            {/* Always on the page, so a change of its words is announced; it takes no room while it is empty. */}
            <p
              role="status"
              data-pinned-status
              className={status ? "mt-3 text-xs leading-[18px] text-muted-foreground" : "text-xs"}
            >
              {status}
            </p>
          </>
        )}
      </PinnedIntro>
    </div>
  );
}
