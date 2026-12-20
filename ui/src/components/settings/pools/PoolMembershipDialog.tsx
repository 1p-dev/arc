import { useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";

/**
 * The one ask when an account leaves a pool (D-1207, Frank 7 Dec 2026): "Remove" inside a pool takes it out of that
 * pool only, naming its other pools with "also remove it from those"; a change that leaves an account in no pool
 * disconnects it, said once in this same dialog. A pool edit or delete that would leave accounts in no pool asks here
 * too (the Arc lead, 19:26). A router's copy is never disconnected here: it lives in the router (Mai, 19:30).
 */
export type PoolMembershipAccount = { id: string; name: string; routerCopy?: boolean; routerName?: string };
export type PoolRef = { id: string; name: string };

export type PoolMembershipAsk =
  | { kind: "remove"; account: PoolMembershipAccount; pool: PoolRef; otherPools: PoolRef[] }
  | { kind: "disconnect"; account: PoolMembershipAccount; pools: PoolRef[] }
  | { kind: "edit"; pool: PoolRef; accounts: PoolMembershipAccount[]; poolsByAccount?: Readonly<Record<string, PoolRef[]>> }
  | { kind: "delete"; pool: PoolRef; accounts: PoolMembershipAccount[]; poolsByAccount?: Readonly<Record<string, PoolRef[]>> };

export const DISCONNECT_MAY_ASK = "A disconnect may ask about chats that use the account, or about its plan.";

function routerLine(accounts: readonly PoolMembershipAccount[]): string | null {
  const copies = accounts.filter((a) => a.routerCopy);
  if (copies.length === 0) return null;
  const router = copies[0]?.routerName ?? "the router";
  return copies.length === 1
    ? `${copies[0]?.name} lives in ${router}: remove it there.`
    : `${copies.map((a) => a.name).join(", ")} live in ${router}: remove them there.`;
}

function names(accounts: readonly PoolMembershipAccount[]): string {
  return accounts.map((a) => a.name).join(", ");
}

export function PoolMembershipDialog({
  ask,
  busy = false,
  note,
  onOpenChange,
  onRemove,
  onDisconnect,
  onMoveToDefault,
}: {
  ask: PoolMembershipAsk | null;
  busy?: boolean;
  /** What happened on the last try, when it stopped part way ("1 of 3 disconnected; …"). */
  note?: string | null;
  onOpenChange: (open: boolean) => void;
  /** `remove` that leaves the account in some pool: take it out of the pool and the ticked others. */
  onRemove: (alsoFromPoolIds: string[]) => void;
  /** The change leaves the accounts in no pool: disconnect them, then apply it. */
  onDisconnect: (alsoFromPoolIds: string[]) => void;
  /** `delete` only: move the accounts to Default instead, disconnecting nothing. */
  onMoveToDefault: () => void;
}) {
  const [alsoFrom, setAlsoFrom] = useState<string[]>([]);
  const askKey = ask
    ? ask.kind === "disconnect"
      ? `disconnect:${ask.account.id}:${ask.pools.map((p) => p.id).join(",")}`
      : `${ask.kind}:${ask.pool.id}:${ask.kind === "remove" ? ask.account.id : ""}`
    : "";
  useEffect(() => setAlsoFrom([]), [askKey]);
  if (!ask) return null;

  let title: string;
  let body: string;
  let warning: string | null = null;
  let blocked: string | null = null;
  let primary: { label: string; run: () => void } | null = null;
  let secondary: { label: string; run: () => void } | null = null;

  if (ask.kind === "remove") {
    const leavesNone = ask.otherPools.every((p) => alsoFrom.includes(p.id));
    title = `Remove ${ask.account.name} from ${ask.pool.name}?`;
    body =
      ask.otherPools.length === 0
        ? `${ask.pool.name} is the only pool it's in.`
        : leavesNone
          ? `It's also in ${ask.otherPools.map((p) => p.name).join(", ")}, and you've chosen to remove it from those too.`
          : `It stays in ${ask.otherPools.map((p) => p.name).join(", ")} unless you remove it from those too.`;
    if (leavesNone) {
      blocked = routerLine([ask.account]);
      warning = blocked ? null : "This is its last pool, so this disconnects the account.";
      primary = blocked ? null : { label: "Disconnect", run: () => onDisconnect(alsoFrom) };
    } else {
      primary = { label: `Remove from ${ask.pool.name}`, run: () => onRemove(alsoFrom) };
    }
  } else if (ask.kind === "disconnect") {
    title = `Disconnect ${ask.account.name}?`;
    body =
      ask.pools.length === 0
        ? "This disconnects the account."
        : `This disconnects it from ${ask.pools.map((p) => p.name).join(", ")}.`;
    blocked = routerLine([ask.account]);
    primary = blocked ? null : { label: "Disconnect", run: () => onDisconnect(ask.pools.map((p) => p.id)) };
  } else if (ask.kind === "edit") {
    title = `Save ${ask.pool.name}?`;
    body = `${names(ask.accounts)} ${ask.accounts.length === 1 ? "is" : "are"} in no other pool.`;
    blocked = routerLine(ask.accounts);
    warning = blocked ? null : `Saving disconnects ${ask.accounts.length === 1 ? "it" : "them"}.`;
    primary = blocked ? null : { label: "Disconnect and save", run: () => onDisconnect([]) };
  } else {
    title = `Delete ${ask.pool.name}?`;
    body = `${ask.accounts.length} ${ask.accounts.length === 1 ? "account is" : "accounts are"} in no other pool and will be disconnected: ${names(ask.accounts)}.`;
    blocked = routerLine(ask.accounts);
    primary = blocked ? null : { label: "Disconnect and delete", run: () => onDisconnect([]) };
    secondary = { label: "Move them to Default instead", run: onMoveToDefault };
  }

  return (
    <AlertDialog open onOpenChange={(open) => !busy && onOpenChange(open)}>
      <AlertDialogContent
        className="w-[calc(100vw-2rem)] rounded-2xl"
        data-pool-membership-dialog={ask.kind}
      >
        <AlertDialogHeader className="text-left">
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>{body}</p>
              {ask.kind === "remove" && ask.otherPools.length > 0 ? (
                <div className="space-y-1.5" data-also-remove>
                  <p className="text-xs font-medium text-foreground">Also remove it from those</p>
                  {ask.otherPools.map((pool) => (
                    <label
                      key={pool.id}
                      className="flex cursor-pointer items-center gap-2 text-sm text-foreground [@media(pointer:coarse)]:min-h-11"
                    >
                      <Checkbox
                        checked={alsoFrom.includes(pool.id)}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          setAlsoFrom((prev) =>
                            checked === true ? [...prev, pool.id] : prev.filter((id) => id !== pool.id),
                          )
                        }
                        aria-label={`Also remove it from ${pool.name}`}
                      />
                      {pool.name}
                    </label>
                  ))}
                </div>
              ) : null}
              {warning ? (
                <p className="font-medium text-foreground" data-last-pool-warning>
                  {warning} {DISCONNECT_MAY_ASK}
                </p>
              ) : null}
              {(ask.kind === "delete" || ask.kind === "disconnect") && !blocked ? <p>{DISCONNECT_MAY_ASK}</p> : null}
              {blocked ? <p className="font-medium text-foreground" data-router-copy-blocked>{blocked}</p> : null}
              {note ? (
                <p className="text-foreground" data-pool-membership-note>
                  {note}
                </p>
              ) : null}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {/* Three buttons on a delete: wrap rather than run past the dialog's edge. */}
        <AlertDialogFooter className="flex-wrap gap-y-2">
          <AlertDialogCancel disabled={busy} className="[@media(pointer:coarse)]:min-h-11">
            {primary || secondary ? "Cancel" : "Close"}
          </AlertDialogCancel>
          {secondary ? (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={secondary.run}
              className="[@media(pointer:coarse)]:min-h-11"
            >
              {secondary.label}
            </Button>
          ) : null}
          {primary ? (
            <Button
              type="button"
              variant={warning || ask.kind !== "remove" ? "destructive" : "default"}
              disabled={busy}
              onClick={primary.run}
              data-pool-membership-confirm
              className="[@media(pointer:coarse)]:min-h-11"
            >
              {primary.label}
            </Button>
          ) : null}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
