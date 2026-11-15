import { AlertTriangle, Loader2, Trash2 } from "lucide-react";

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
import { Notice, NoticeText } from "@/components/ui/notice";
import type { VaultItem, VaultItemReference } from "@/gateway/vaultApi";

/**
 * Delete an item, after checking what still uses it. With nothing using it
 * the button reads Delete item; when something does, or the check failed, it
 * reads Force delete item and says what will break.
 */
export function VaultDeleteDialog({
  target,
  references,
  checking,
  checkFailed,
  deleting,
  onCancel,
  onDelete,
}: {
  target: VaultItem | null;
  references?: VaultItemReference[];
  checking: boolean;
  checkFailed: boolean;
  deleting: boolean;
  onCancel: () => void;
  onDelete: (force: boolean) => void;
}) {
  const force = checkFailed || (references?.length ?? 0) > 0;
  return (
    <AlertDialog open={target !== null} onOpenChange={(open) => { if (!open && !deleting) onCancel(); }}>
      <AlertDialogContent data-assist-surface="Vault > Delete item">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {target?.metadata.title}?</AlertDialogTitle>
          <AlertDialogDescription>
            This deletes every saved version of this item and removes all access to it. It cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <VaultDeleteReferences references={references} loading={checking} failed={checkFailed} />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={deleting || checking}
            onClick={(event) => {
              event.preventDefault();
              onDelete(force);
            }}
          >
            {deleting ? <Loader2 className="animate-spin" /> : <Trash2 />}
            {force ? "Force delete item" : "Delete item"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function VaultDeleteReferences({
  references,
  loading,
  failed,
}: {
  references?: VaultItemReference[];
  loading: boolean;
  failed: boolean;
}) {
  if (loading) {
    return (
      <Notice role="status">
        <Loader2 className="animate-spin" aria-hidden="true" />
        <NoticeText>Checking what still uses this item…</NoticeText>
      </Notice>
    );
  }
  if (failed) {
    return (
      <Notice tone="danger" accent>
        <AlertTriangle aria-hidden="true" />
        <NoticeText>We couldn't check everything that uses this item, so a plain delete is blocked. A force delete may break integrations or leave stale settings behind.</NoticeText>
      </Notice>
    );
  }
  if (!references?.length) {
    return (
      <Notice>
        <NoticeText>Nothing is using this item.</NoticeText>
      </Notice>
    );
  }
  return (
    <Notice tone="danger" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>
        {references.length === 1 ? "1 thing still uses" : `${references.length} things still use`} this item and will break.
        Remove them first, or force delete if that breakage is intended.
      </NoticeText>
      <div className="mt-3 max-h-48 divide-y divide-border overflow-y-auto rounded-lg bg-card pr-1 shadow-surface">
        {references.map((reference) => (
          <div key={`${reference.source}:${reference.referenceId}`} className="px-3 py-2 text-xs">
            <div className="font-medium capitalize text-foreground">{reference.source.replaceAll("-", " ")}</div>
            <div className="mt-0.5 break-words text-muted-foreground">{reference.location}</div>
            {reference.purpose ? <div className="mt-0.5 break-words text-muted-foreground">{reference.purpose}</div> : null}
          </div>
        ))}
      </div>
    </Notice>
  );
}
