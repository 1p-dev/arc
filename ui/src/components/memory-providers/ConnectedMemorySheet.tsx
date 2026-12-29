import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { TriangleAlert } from "lucide-react";
import { BillingChip } from "@/components/routing-list/BillingChip";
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
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useGateway } from "@/gateway/hooks";
import { memoryAccountsApi, type ConnectedMemory } from "@/gateway/memoryAccountsApi";
import { billingCanCost } from "@/lib/billingPhrase";
import {
  MEMORY_ACCESS_WORDS,
  MEMORY_USE_WORDS,
  REPOSITORY_SEARCH_LINE,
  memoryKeptAt,
  memoryKindLabel,
  memoryLeavesLine,
  memoryPayerLine,
  memoryTwinLine,
  memoryUsedIn,
  repositoryBranchWords,
  repositoryKeptAt,
  repositoryLeavesLine,
  repositoryName,
} from "@/lib/memory-providers";
import { toast } from "sonner";
import { SpaceKindChip } from "./SpaceKindChip";
import { SpaceTitleEditor } from "./SpaceTitleEditor";

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm text-foreground [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * A memory connected from an account, opened from the Memories page's list: where it is kept and what leaves
 * the instance, the level this instance holds on it and who pays, whether agents use or update it, why it is
 * used by itself or waits for a pick, the projects it is used in and any other way into the same space, with
 * **Where it is used** and **Disconnect**, and a rename on its title (a local title over its provider's, which an
 * empty one goes back to). Every line is the runtime's view of it (`memory_accounts.list`).
 * The space's page and Members tab in the provider's own web app are left out until the runtime gives their
 * address: none is built here.
 */
export function ConnectedMemorySheet({
  memory,
  projectName,
  onClose,
  onEdit,
  onChanged,
}: {
  /** The memory to show; null closes the sheet. */
  memory: ConnectedMemory | null;
  projectName: (id: string) => string;
  onClose: () => void;
  onEdit: (memory: ConnectedMemory) => void;
  onChanged: () => void;
}) {
  const gateway = useGateway();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);

  const disconnect = async () => {
    if (!memory) return;
    setBusy(true);
    try {
      await memoryAccountsApi.disconnect(gateway, memory.sourceId);
      toast.success(`Disconnected ${memory.name}.`);
      onChanged();
      onClose();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  };

  const leaves = memory?.repository ? repositoryLeavesLine(memory.repository, memory) : memory ? memoryLeavesLine(memory) : null;
  return (
    <Sheet open={memory !== null} onOpenChange={(next) => (next ? undefined : onClose())}>
      <SheetContent
        side="right"
        scrolls
        className="w-full sm:max-w-md"
        bodyClassName="flex flex-col gap-5 [--window-band:4.75rem] [&_[data-sheet-close]]:flex [&_[data-sheet-close]]:h-11 [&_[data-sheet-close]]:w-11 [&_[data-sheet-close]]:items-center [&_[data-sheet-close]]:justify-center"
        data-connected-memory-card={memory?.sourceId}
      >
        {memory ? (
          <>
            <SheetHeader className="space-y-1.5 pr-12 text-left">
              <SpaceTitleEditor
                space={memory.id}
                title={memory.name}
                clearsTo={memory.providerTitle ?? memory.name}
                onRenamed={onChanged}
                heading={<SheetTitle className="[overflow-wrap:anywhere]">{memory.name}</SheetTitle>}
              />
              {memory.titleFrom === "local" && memory.providerTitle ? (
                <p className="text-xs text-muted-foreground" data-provider-title>
                  Called {memory.providerTitle} at {memory.providerName}
                </p>
              ) : null}
              <SheetDescription asChild>
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <SpaceKindChip kind={memoryKindLabel(memory)} />
                  <code className="[overflow-wrap:anywhere]">{memory.ref}</code>
                </div>
              </SheetDescription>
            </SheetHeader>

            {memory.doubledBy?.map((twin) => (
              <Notice key={twin.sourceId} tone="warning" accent data-doubled-by={twin.sourceId}>
                <TriangleAlert aria-hidden />
                <NoticeText>{memoryTwinLine(twin)}</NoticeText>
              </Notice>
            ))}

            <dl className="space-y-3">
              <Fact label="Kept">
                {memory.repository ? repositoryKeptAt(memory.repository, memory) : memoryKeptAt(memory)}
                {leaves ? <span className="mt-0.5 block text-xs text-muted-foreground">{leaves}</span> : null}
              </Fact>
              {memory.repository ? (
                <>
                  <Fact label="Repository">
                    <code data-memory-repository>{repositoryName(memory.repository)}</code>
                  </Fact>
                  <Fact label="Branch">
                    <span data-memory-branch>{repositoryBranchWords(memory.repository)}</span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">{REPOSITORY_SEARCH_LINE}</span>
                  </Fact>
                </>
              ) : null}
              {memory.held?.owner ? <Fact label="Owner">{memory.held.owner}</Fact> : null}
              <Fact label="Account">
                {memory.account.name} <span className="text-muted-foreground">at {memory.host}</span>
              </Fact>
              {memory.held?.levelLabel ? <Fact label="Your level">{memory.held.levelLabel}</Fact> : null}
              {billingCanCost(memory.bills) ? (
                <Fact label="Who pays">
                  <span className="flex flex-wrap items-center gap-1.5">
                    {memoryPayerLine(memory.held?.payer)}
                    <BillingChip phrase={memory.bills} />
                  </span>
                </Fact>
              ) : null}
              <Fact label="Agents may">{MEMORY_ACCESS_WORDS[memory.access]}</Fact>
              <Fact label="Used">
                {MEMORY_USE_WORDS[memory.use]}
                {memory.use === "when-picked" ? (
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    Agents search it when a search names it. Change that on{" "}
                    <Link to="/admin/memory/accounts" className="text-primary hover:underline">
                      Memory Accounts
                    </Link>
                    .
                  </span>
                ) : null}
              </Fact>
              <Fact label="Projects">{memoryUsedIn(memory, projectName)}</Fact>
            </dl>

            <div className="mt-auto flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" disabled={busy} className="[@media(pointer:coarse)]:min-h-11" onClick={() => setAsking(true)}>
                Disconnect
              </Button>
              <Button type="button" className="[@media(pointer:coarse)]:min-h-11" onClick={() => onEdit(memory)}>
                Where it is used
              </Button>
            </div>

            <AlertDialog open={asking} onOpenChange={(open) => (!open && !busy ? setAsking(false) : undefined)}>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Disconnect {memory.name}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    Agents stop searching it here. Nothing at {memory.providerName}
                    {memory.repository ? ` or in ${repositoryName(memory.repository)}` : ""} is deleted, and you can
                    connect it again from its account.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
                  <AlertDialogAction disabled={busy} onClick={() => void disconnect()}>
                    Disconnect
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
