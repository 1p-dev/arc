import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import type { ChatSettingsPageProps } from "../contract";
import type { PinnedItem } from "./pins-answer";
import { PinnedIntro } from "./PinnedIntro";
import { PinnedItemsSection } from "./PinnedItemsSection";
import { REMOVE_REFUSED, removedStatus, triggerUpdatedStatus, UPDATE_REFUSED } from "./pinned-words";
import { usePinnedItems } from "./usePinnedItems";

const isDelivered = (item: PinnedItem) => item.kind === "file" || item.kind === "text";
const NO_ITEMS: readonly PinnedItem[] = [];

/**
 * Pinned items › Pinned: what is pinned to the chat (private-repo/1p/plans/session-compaction-strategies/
 * sections/08-the-session-modal.md, and the pins plan, private-repo/1p/plans/compaction/sections/12-pins.md). It is
 * given the session key and whether the chat is read-only and nothing else, and reads and changes the chat's pinned
 * items itself through the gateway's `pins.*` methods, the implementation the agents' `pins` tool uses. Adding one is
 * the section's other page (`AddPinnedItemPage`).
 *
 * Top to bottom: what pinned items are, with the total against the limit; the files and texts, in the order the
 * model reads them; then the skills and tools kept loaded, when there are any. Each item shows its size and who
 * added it, and can be removed. A read-only chat shows the same list and changes nothing. The runtime keeps no order
 * to change, so there is no reordering: the files and texts reach the model in the order they were added.
 */
export default function PinnedItemsPage({ sessionKey, readOnly }: ChatSettingsPageProps) {
  const { load, busy, retry, setTriggers, remove } = usePinnedItems(sessionKey);
  const [status, setStatus] = useState<string | null>(null);
  const [removeProblem, setRemoveProblem] = useState<string | null>(null);
  const filesListRef = useRef<HTMLUListElement>(null);
  const loadedListRef = useRef<HTMLUListElement>(null);
  const focusAfterRemove = useRef<{ list: HTMLUListElement | null; index: number } | null>(null);

  // A removed row takes its button with it: focus goes to the row now in its place, or the one before; when its
  // list has gone with it, to the other list, and when nothing is left, to the line that says the list is empty, so
  // the keyboard is never dropped.
  const pageRef = useRef<HTMLDivElement>(null);
  const items = load.status === "ready" ? load.list.items : NO_ITEMS;
  useEffect(() => {
    const target = focusAfterRemove.current;
    if (target === null) return;
    focusAfterRemove.current = null;
    const buttons = target.list?.isConnected
      ? Array.from(target.list.querySelectorAll<HTMLButtonElement>("[data-pinned-item] button[data-pinned-remove]"))
      : [];
    const next =
      buttons[Math.min(target.index, buttons.length - 1)] ??
      pageRef.current?.querySelector<HTMLElement>("[data-pinned-item] button[data-pinned-remove], [data-pinned-empty]");
    next?.focus();
  }, [items]);

  const delivered = items.filter(isDelivered);
  const loaded = items.filter((item) => !isDelivered(item));

  const onTogglePreCompaction = async (item: PinnedItem, enabled: boolean) => {
    setStatus(null);
    setRemoveProblem(null);
    const nextTriggers = enabled
      ? [...item.triggers.filter((trigger) => trigger !== "pre-compaction"), "pre-compaction" as const]
      : item.triggers.filter((trigger) => trigger !== "pre-compaction");
    const answer = await setTriggers(item.id, nextTriggers);
    if (answer.ok === false) {
      setRemoveProblem(answer.code === "refused" ? UPDATE_REFUSED : answer.message);
      return;
    }
    setStatus(triggerUpdatedStatus(item, enabled));
  };

  const onRemove = async (item: PinnedItem) => {
    setStatus(null);
    setRemoveProblem(null);
    // Set before the call: the list the answer brings may render before this function goes on.
    focusAfterRemove.current = {
      list: isDelivered(item) ? filesListRef.current : loadedListRef.current,
      index: (isDelivered(item) ? delivered : loaded).findIndex((row) => row.id === item.id),
    };
    const answer = await remove(item.id);
    if (answer.ok === false) {
      focusAfterRemove.current = null;
      // Refused: the item has most likely gone already (the runtime's own words for that name its tool), and the
      // list is read again. Anything else is the connection, in its own words.
      setRemoveProblem(answer.code === "refused" ? REMOVE_REFUSED : answer.message);
      return;
    }
    setStatus(removedStatus(item));
  };

  return (
    <div ref={pageRef} data-pinned-items-page>
      <PinnedIntro load={load} readOnly={readOnly} retry={retry}>
        {() => (
          <div className="space-y-10">
            <PinnedItemsSection
              title="Files and texts"
              description="Given to the model in full, in this order."
              items={delivered}
              empty={
                readOnly
                  ? "Nothing is pinned to this chat."
                  : "Nothing is pinned to this chat yet. Add a file or a text under Add; the agent can add items too."
              }
              sessionKey={sessionKey}
              readOnly={readOnly}
              busy={busy}
              listRef={filesListRef}
              onTogglePreCompaction={(item, enabled) => void onTogglePreCompaction(item, enabled)}
              onRemove={(item) => void onRemove(item)}
            >
              {/* Always on the page, so a change of its words is announced; it takes no room while it is empty. */}
              <p
                role="status"
                data-pinned-status
                className={cn("text-xs leading-[18px] text-muted-foreground", status && "mt-2")}
              >
                {status}
              </p>
              {removeProblem ? (
                <p role="alert" className="mt-2 text-xs leading-[18px] text-destructive">
                  {removeProblem}
                </p>
              ) : null}
            </PinnedItemsSection>

            {loaded.length > 0 ? (
              <PinnedItemsSection
                title="Skills and tools"
                description="Kept loaded for this chat after every compaction. The agent adds these itself. Skills count towards the total; tools do not."
                items={loaded}
                sessionKey={sessionKey}
                readOnly={readOnly}
                busy={busy}
                listRef={loadedListRef}
                onTogglePreCompaction={(item, enabled) => void onTogglePreCompaction(item, enabled)}
                onRemove={(item) => void onRemove(item)}
              />
            ) : null}
          </div>
        )}
      </PinnedIntro>
    </div>
  );
}
