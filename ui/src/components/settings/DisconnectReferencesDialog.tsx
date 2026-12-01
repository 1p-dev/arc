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
import { referencesCountLines, type ReferencesLeft } from "@/gateway/disconnectReferences";

/** The most places named one by one; the counts above them always cover every one. */
const NAMED = 8;

/**
 * Disconnecting while things still name the connection (T-763d03a052cd): says what is left, in counts, and asks
 * once. Nothing is removed until "Disconnect anyway"; Cancel leaves everything as it was. Retargeting first moves
 * them onto another connection (its own step).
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
  const named = left ? left.references.slice(0, NAMED) : [];
  const unnamed = left ? left.references.length - named.length + left.more : 0;
  return (
    <AlertDialog open={left !== null} onOpenChange={(open) => (open ? undefined : onCancel())}>
      <AlertDialogContent data-disconnect-references>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect {name}? Some things still use it</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-left">
              <ul className="list-disc space-y-0.5 pl-5 text-foreground" data-disconnect-counts>
                {lines.map((line) => (
                  <li key={line.group} data-group={line.group}>
                    {line.text}
                  </li>
                ))}
              </ul>
              {named.length > 0 && (
                <ul className="space-y-0.5 text-xs text-muted-foreground" data-disconnect-places>
                  {named.map((ref) => (
                    <li key={`${ref.group}:${ref.where}`} className="truncate">
                      {ref.where}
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
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction onClick={() => left && onConfirm(left)}>Disconnect anyway</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
