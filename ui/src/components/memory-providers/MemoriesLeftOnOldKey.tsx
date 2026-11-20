import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import { NoticeText, NoticeTitle, noticeClassName } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import {
  memoryAccountsApi,
  useRefreshMemoryAccounts,
  type ConnectedMemory,
  type MemoryAccount,
  type MemoryLeftOnOldKey,
} from "@/gateway/memoryAccountsApi";
import { leftOnOldKeyStep } from "@/lib/memory-providers";

/**
 * The memories connected from an account that its key did not reach when it was added again
 * (`memory_accounts.add`'s `leftOnOldKey`): each still searches with the key it had, so the operator is told
 * which, by title and ref, and the step that moves it. **Connect again** is the Memories page's own action
 * (connect from the account, keeping the places it had), offered where the memory is listed with its space.
 * Nothing shows when the list is empty. The list and what was connected again are the caller's, so the spaces
 * step and the last step say the same.
 */
export function MemoriesLeftOnOldKey({
  account,
  left,
  memories,
  moved,
  onMoved,
  takeFocus = false,
}: {
  account: MemoryAccount;
  left: readonly MemoryLeftOnOldKey[];
  /** The connected memories as the list gives them, for each one's ref and space. */
  memories: readonly ConnectedMemory[];
  /** The ids connected again since the add. */
  moved: ReadonlySet<string>;
  onMoved: (id: string) => void;
  /** Shown straight after the save: the focus, lost with the form, comes to the heading, which a reader announces. */
  takeFocus?: boolean;
}) {
  const gateway = useGateway();
  const refreshAccounts = useRefreshMemoryAccounts();
  const ids = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const movedLines = useRef(new Map<string, HTMLElement>());
  const focusAfterMove = useRef<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refused, setRefused] = useState<Record<string, string>>({});

  useEffect(() => {
    if (takeFocus) headingRef.current?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, as it is first shown

  useEffect(() => {
    // The pressed button went with the move: its row's line takes the focus, unless the operator moved it elsewhere.
    const id = focusAfterMove.current;
    if (!id || !moved.has(id)) return;
    focusAfterMove.current = null;
    movedLines.current.get(id)?.focus();
  }, [moved]);

  if (left.length === 0) return null;

  const connectAgain = async (entry: MemoryLeftOnOldKey, space: string, event: MouseEvent<HTMLButtonElement>) => {
    if (busy) return;
    const button = event.currentTarget;
    setBusy(entry.id);
    setRefused((all) => {
      const next = { ...all };
      delete next[entry.id];
      return next;
    });
    try {
      await memoryAccountsApi.connectAgain(gateway, { account: account.id, space });
      if (document.activeElement === button) focusAfterMove.current = entry.id;
      refreshAccounts();
      onMoved(entry.id);
    } catch (error) {
      setRefused((all) => ({ ...all, [entry.id]: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(null);
    }
  };

  const still = left.filter((entry) => !moved.has(entry.id)).length;
  const title =
    still === 0
      ? "Every memory is on the account's key now"
      : still === 1
        ? "1 memory is still on its old key"
        : `${still} memories are still on their old key`;
  return (
    <section
      aria-labelledby={`${ids}-title`}
      data-memories-left-on-old-key={account.id}
      className={noticeClassName({ tone: still === 0 ? "success" : "warning", accent: true })}
    >
      <NoticeTitle>
        <h3 id={`${ids}-title`} ref={headingRef} tabIndex={-1}>
          {title}
        </h3>
      </NoticeTitle>
      {still > 0 ? (
        <NoticeText>
          {still === 1
            ? "It searches as before, with the key it had, until it moves onto the account's key."
            : "They search as before, with the key they had, until each moves onto the account's key."}
        </NoticeText>
      ) : null}
      <ul className="mt-2 divide-y divide-border/50">
        {left.map((entry, index) => {
          const memory = memories.find((row) => row.id === entry.id);
          const done = moved.has(entry.id);
          const nameId = `${ids}-${index}`;
          return (
            <li
              key={entry.id}
              data-left-on-old-key={entry.id}
              className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 py-2"
            >
              <div className="min-w-0 flex-1 basis-56 space-y-0.5">
                <p id={nameId} className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                  {entry.title}
                </p>
                {memory?.ref ? (
                  <code className="block text-[10px] text-muted-foreground [overflow-wrap:anywhere]">{memory.ref}</code>
                ) : null}
                {done ? (
                  <p
                    tabIndex={-1}
                    ref={(element) => {
                      if (element) movedLines.current.set(entry.id, element);
                      else movedLines.current.delete(entry.id);
                    }}
                    className="text-xs text-muted-foreground"
                  >
                    Connected again, on the account's key.
                  </p>
                ) : (
                  <p className="text-xs leading-relaxed text-muted-foreground">{leftOnOldKeyStep(entry.code, account)}</p>
                )}
                {!done && refused[entry.id] ? (
                  <p role="alert" className="text-xs text-destructive">
                    {refused[entry.id]}
                  </p>
                ) : null}
              </div>
              {!done && memory ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  aria-describedby={nameId}
                  disabled={busy !== null && busy !== entry.id}
                  className="shrink-0 [@media(pointer:coarse)]:min-h-11"
                  onClick={(event) => void connectAgain(entry, memory.space, event)}
                >
                  {busy === entry.id ? "Connecting…" : "Connect again"}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
