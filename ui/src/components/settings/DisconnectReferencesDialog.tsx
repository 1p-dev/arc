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
import { referencesCountLines, type ReferencesLeft } from "@/gateway/disconnectReferences";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { pickNamedReferences, routingPlaceOf } from "@/components/settings/disconnectReferencePlace";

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

/**
 * Disconnecting while things still name the connection (T-763d03a052cd): says what is left, in counts, and asks
 * once. Nothing is removed until "Disconnect anyway"; Cancel leaves everything as it was. Retargeting first moves
 * them onto another connection (its own step).
 *
 * Layout (Frank, 7 Dec 2026, "this modal is still broken"): the window's grid is one `minmax(0, 1fr)` column, so a
 * long chat title can't widen it past its box (an `auto` track grows to a nowrap row's full width, which pushed the
 * closing sentence and "Disconnect anyway" outside). The body scrolls inside a window capped at the screen's height, so
 * the buttons always stay in view.
 */
export function DisconnectReferencesDialog({
  name,
  left,
  onCancel,
  onConfirm,
}: {
  /** The connection as the page names it. */
  name: string;
  left: ReferencesLeft | null;
  onCancel: () => void;
  onConfirm: (left: ReferencesLeft) => void;
}) {
  const lines = left ? referencesCountLines(left) : [];
  const named = left ? pickNamedReferences(left.references, NAMED) : [];
  const unnamed = left ? Math.max(0, left.total - named.length) : 0;
  return (
    <AlertDialog open={left !== null} onOpenChange={(open) => (open ? undefined : onCancel())}>
      <AlertDialogContent
        data-disconnect-references
        className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto]"
      >
        <AlertDialogHeader className="min-h-0 min-w-0 overflow-y-auto" data-disconnect-body>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">Disconnect {name}? Some things still use it</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="min-w-0 space-y-3 text-left [overflow-wrap:anywhere]">
              <ul className="list-disc space-y-0.5 pl-5 text-foreground" data-disconnect-counts>
                {lines.map((line) => (
                  <li key={line.group} data-group={line.group}>
                    {line.text}
                  </li>
                ))}
              </ul>
              {named.length > 0 && (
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
                      ) : ref.group === "routing" ? (
                        <PlaceLink {...routingPlaceOf(ref.where)} onNavigate={onCancel} />
                      ) : (
                        <span title={ref.where}>{ref.where}</span>
                      )}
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
              <p>
                After it is disconnected they point at models nothing serves until each is changed. To keep them
                working, ask your agent to move them onto another connection first.
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter data-disconnect-buttons>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction onClick={() => left && onConfirm(left)}>Disconnect anyway</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
