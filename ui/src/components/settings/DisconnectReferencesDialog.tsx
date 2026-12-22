import { Link, useInRouterContext } from "react-router-dom";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useChatDeliveryTitle } from "@/components/cron/useChatDeliveryTitle";
import { NEW_CHAT_TITLE } from "@/components/session-helpers";
import {
  ACCOUNT_NAMED_GROUPS,
  accountDependentsCountLines,
  referencesCountLines,
  type AccountDependentsLeft,
  type ReferencesLeft,
} from "@/gateway/disconnectReferences";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { pickNamedReferences, referencePlaceOf } from "@/components/settings/disconnectReferencePlace";

/**
 * The most places named one by one, taken across groups; the counts above them always cover every one, and "and N
 * more" says what is left. Six keeps the window short enough for a laptop browser at about 950×530 (Frank, 7 Dec 2026).
 */
const NAMED = 6;

const PLACE_LINK_CLASS =
  "text-foreground underline decoration-muted-foreground/60 underline-offset-2 hover:decoration-foreground";

/** A place by name, linked when it has a page. One line with an ellipsis; the full name on hover. */
function PlaceLink({ label, href, onNavigate }: { label: string; href?: string; onNavigate: () => void }) {
  const inRouter = useInRouterContext();
  if (!href) return <span title={label}>{label}</span>;
  return inRouter ? (
    <Link to={href} onClick={onNavigate} className={PLACE_LINK_CLASS} title={label}>
      {label}
    </Link>
  ) : (
    <a href={href} onClick={onNavigate} className={PLACE_LINK_CLASS} title={label}>
      {label}
    </a>
  );
}

/** One chat reference, shown by its human title and linked to the chat — never its raw session key or field names. */
function ChatReferenceItem({
  sessionKey,
  onNavigate,
}: {
  sessionKey: string;
  onNavigate: () => void;
}) {
  const title = useChatDeliveryTitle(sessionKey);
  return <PlaceLink label={title} href={chatPathForSessionKey(sessionKey)} onNavigate={onNavigate} />;
}

/** "3 chats started by coder": spawned chats pinned to the account, one line per spawning agent. */
function spawnedByLine(line: { agentId: string; chats: number }): string {
  return `${line.chats} ${line.chats === 1 ? "chat" : "chats"} started by ${line.agentId}`;
}

/**
 * Disconnecting while things still name the connection (T-763d03a052cd): says what is left, in counts. When only
 * chats name it, it asks once and nothing is removed until "Disconnect anyway"; Cancel leaves everything as it was.
 * When anything else does (`refuses`), the runtime lets nothing through, so the window only shows the list
 * and how to fix it, with one "Close" button.
 *
 * `mode="account"` is the same window for removing an account (`account_dependents_left`): "Remove {account}?" with a
 * "Remove" button when only chats are pinned to it, "Can't remove {account} yet" with "Close" otherwise. Spawned chats
 * are one line per spawning agent.
 *
 * Layout (Frank, 7 Dec 2026, "this modal is still broken"): the window's grid is one `minmax(0, 1fr)` column, so a
 * long chat title can't widen it past its box (an `auto` track grows to a nowrap row's full width, which pushed the
 * closing sentence and "Disconnect anyway" outside). The body scrolls inside a window capped at the screen's height, so
 * the buttons always stay in view.
 */
export function DisconnectReferencesDialog<L extends ReferencesLeft | AccountDependentsLeft>({
  name,
  left,
  mode = "disconnect",
  onCancel,
  onConfirm,
}: {
  /** The connection (or, in account mode, the account) as the page names it. */
  name: string;
  left: L | null;
  mode?: "disconnect" | "account";
  onCancel: () => void;
  onConfirm: (left: L) => void;
}) {
  const account = mode === "account";
  const accountLeft = account && left ? (left as AccountDependentsLeft) : null;
  const refuses = left ? left.refuses : false;
  const lines: Array<{ group: string; text: string }> = !left
    ? []
    : accountLeft
      ? accountDependentsCountLines(accountLeft)
      : referencesCountLines(left as ReferencesLeft);
  const named = !left
    ? []
    : accountLeft
      ? pickNamedReferences(accountLeft.references, NAMED, ACCOUNT_NAMED_GROUPS)
      : pickNamedReferences((left as ReferencesLeft).references, NAMED);
  const spawned = accountLeft ? accountLeft.spawnedBy : [];
  const spawnedChats = accountLeft ? accountLeft.counts.spawnedChats : 0;
  const unnamed = left ? Math.max(0, left.total - named.length - spawnedChats) : 0;
  const title = account
    ? refuses
      ? `Can't remove ${name} yet`
      : `Remove ${name}?`
    : refuses
      ? `Can't disconnect ${name} yet`
      : `Disconnect ${name}? Some things still use it`;
  const fixLine = account
    ? "Change each one listed to another account first, then remove it."
    : "Change each one listed to another connection first, then disconnect it.";
  return (
    <AlertDialog open={left !== null} onOpenChange={(open) => (open ? undefined : onCancel())}>
      <AlertDialogContent
        data-disconnect-references
        data-refuses={refuses ? "true" : undefined}
        className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto]"
      >
        <AlertDialogHeader className="min-h-0 min-w-0 overflow-y-auto" data-disconnect-body>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">{title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="min-w-0 space-y-3 text-left [overflow-wrap:anywhere]">
              <ul className="list-disc space-y-0.5 pl-5 text-foreground" data-disconnect-counts>
                {lines.map((line) => (
                  <li key={line.group} data-group={line.group}>
                    {line.text}
                  </li>
                ))}
              </ul>
              {(named.length > 0 || spawned.length > 0) && (
                <ul className="min-w-0 space-y-0.5 text-xs text-muted-foreground" data-disconnect-places>
                  {named.map((ref, idx) => (
                    <li
                      key={ref.group === "chats" && ref.sessionKey ? `chats:${ref.sessionKey}` : `${ref.group}:${ref.where}:${idx}`}
                      data-group={ref.group}
                      className="truncate leading-5"
                    >
                      {ref.group === "chats" ? (
                        ref.sessionKey ? (
                          <ChatReferenceItem sessionKey={ref.sessionKey} onNavigate={onCancel} />
                        ) : (
                          NEW_CHAT_TITLE
                        )
                      ) : (
                        <PlaceLink {...referencePlaceOf(ref)} onNavigate={onCancel} />
                      )}
                    </li>
                  ))}
                  {spawned.map((line) => (
                    <li key={`spawned:${line.agentId}`} data-group="spawnedChats" className="truncate leading-5">
                      {spawnedByLine(line)}
                    </li>
                  ))}
                  {unnamed > 0 && <li>and {unnamed} more</li>}
                </ul>
              )}
              {left && left.unread.length > 0 ? (
                <p data-disconnect-unread className="text-xs text-foreground">
                  Not all read, so there may be more: {left.unread.join("; ")}.
                </p>
              ) : null}
              {refuses ? (
                <p data-disconnect-message>{left?.message || fixLine}</p>
              ) : account ? (
                <p data-disconnect-message>
                  {left?.message ||
                    "Nothing stops these chats yet. On its next turn, a chat set to this account moves to another account of the same provider, and nothing in the chat says so. A chat whose model was picked on this account may move to another account or to the default model. A different account may pay. A chat on a pool this leaves empty gets no answer until the pool has an account again or the chat is moved to another pool."}
                </p>
              ) : (
                <p data-disconnect-message>
                  {left?.message ||
                    "Nothing stops these chats yet. On its next turn, a chat on one of its models gets no answer until it is changed; a chat whose model was picked on one of its router accounts moves to the same model elsewhere or to the default model. A different account may pay. To keep them working, ask your agent to move them onto another connection first."}
                </p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter data-disconnect-buttons>
          {refuses ? (
            <AlertDialogCancel>Close</AlertDialogCancel>
          ) : (
            <>
              <AlertDialogCancel>Keep it</AlertDialogCancel>
              <AlertDialogAction onClick={() => left && onConfirm(left)}>
                {account ? "Remove" : "Disconnect anyway"}
              </AlertDialogAction>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
