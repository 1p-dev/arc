import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AddProviderButton } from "@/components/add-account/AddProviderButton";
import { CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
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
import { Card } from "@/components/ui/card";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import {
  memoryAccountsApi,
  useMemoryAccounts,
  type ConnectedMemory,
  type MemoryAccount,
} from "@/gateway/memoryAccountsApi";
import { MEMORY_ACCESS_WORDS, MEMORY_PLACE_WORDS, memoryKeptAt, memoryLeavesLine } from "@/lib/memory-providers";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { ConnectMemorySheet } from "./ConnectMemorySheet";

/**
 * The memories connected from a memory account, on the Memories page beside
 * the instance's own Memory Spaces (memory-space-providers, section 03). Each
 * card says where the memory is kept and what leaves the instance for it, how
 * its account bills and where it is used, and changes or ends its connection.
 * In a project, only the memories that project uses are shown. Under them,
 * "Add a memory provider" opens the Add an account dialog on its Memory group,
 * as each kind's page offers its own.
 */
export function ConnectedMemories({ search = "" }: { search?: string }) {
  const { data, refresh } = useMemoryAccounts();
  const { allProjects, scopeProjectId, projects } = useProject();
  const [editing, setEditing] = useState<ConnectedMemory | null>(null);
  const [connectingFrom, setConnectingFrom] = useState<MemoryAccount | null>(null);
  const connectable = (data?.accounts ?? []).filter((account) => account.connectsSpaces);
  const projectName = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const shown = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (data?.memories ?? []).filter((memory) => {
      if (!allProjects && scopeProjectId && !memory.everyProject && !memory.projectIds.includes(scopeProjectId)) return false;
      return !query || `${memory.name} ${memory.providerName} ${memory.space}`.toLowerCase().includes(query);
    });
  }, [allProjects, data?.memories, scopeProjectId, search]);
  const editingAccount = editing ? data?.accounts.find((account) => account.id === editing.account.id) : undefined;
  return (
    <section aria-labelledby="connected-memories-title" className="space-y-3" data-connected-memories>
      <div className="space-y-1">
        <h2 id="connected-memories-title" className="text-base font-semibold text-foreground">
          From your memory accounts
        </h2>
        <p className="text-sm text-muted-foreground">
          {shown.length > 0
            ? "Memories kept by Fold or a Fold Community server and connected here from their account. Agents search them beside your Memory Spaces."
            : "A fold space, or a project on your own Fold Community server, can be connected to your projects as a memory. Agents then search it beside your Memory Spaces."}
        </p>
      </div>
      {shown.length > 0 ? (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {shown.map((memory) => (
          <ConnectedMemoryCard
            key={memory.sourceId}
            memory={memory}
            projectName={(id) => projectName.get(id) ?? id}
            onEdit={() => setEditing(memory)}
            onChanged={() => void refresh()}
          />
        ))}
      </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {connectable.map((account) => (
          <Button
            key={account.id}
            type="button"
            size="sm"
            variant="secondary"
            // A long account name wraps rather than running off a phone's edge.
            className="h-auto min-h-9 max-w-full whitespace-normal py-1.5 text-left [@media(pointer:coarse)]:min-h-11"
            onClick={() => setConnectingFrom(account)}
          >
            Connect a memory from {account.name}
          </Button>
        ))}
        <AddProviderButton group="memory" onChanged={() => void refresh()} />
      </div>
      <ConnectMemorySheet
        account={connectingFrom}
        onClose={() => setConnectingFrom(null)}
        onConnected={() => void refresh()}
      />
      <ConnectMemorySheet
        account={editing && editingAccount ? editingAccount : null}
        memory={editing}
        onClose={() => setEditing(null)}
        onConnected={() => void refresh()}
      />
    </section>
  );
}

function ConnectedMemoryCard({
  memory,
  projectName,
  onEdit,
  onChanged,
}: {
  memory: ConnectedMemory;
  projectName: (id: string) => string;
  onEdit: () => void;
  onChanged: () => void;
}) {
  const gateway = useGateway();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const leaves = memoryLeavesLine(memory);
  const where = memory.everyProject
    ? "Every project"
    : memory.projectIds.map(projectName).join(", ") || "No project";

  const disconnect = async () => {
    setBusy(true);
    try {
      await memoryAccountsApi.disconnect(gateway, memory.sourceId);
      toast.success(`Disconnected ${memory.name}.`);
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  };

  return (
    <Card className="flex flex-col rounded-2xl border-border p-4 shadow-sm" data-connected-memory={memory.sourceId}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold">{memory.name}</h3>
          <code className="block truncate text-[10px] text-muted-foreground">{memory.ref}</code>
        </div>
        <span className={cn(CHIP_BASE, CHIP_NEUTRAL, "shrink-0")}>{memory.providerName}</span>
      </div>
      <div className="mt-3 space-y-1.5 text-xs leading-relaxed text-muted-foreground">
        <p>{memoryKeptAt(memory)}</p>
        {leaves ? <p>{leaves}</p> : null}
        {memory.account.place === "when-picked" ? (
          <p>
            <span className="font-medium text-foreground">{MEMORY_PLACE_WORDS["when-picked"]}:</span> agents search it
            when a search names it. Change that on{" "}
            <Link to="/admin/accounts" className="text-primary hover:underline">
              Accounts
            </Link>
            .
          </p>
        ) : null}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <span className={cn(CHIP_BASE, CHIP_NEUTRAL)}>{MEMORY_ACCESS_WORDS[memory.access]}</span>
        <BillingChip phrase={memory.bills} />
      </div>
      <div className="mt-auto border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
        <div className="mt-1 truncate" title={where}>
          Used in: {where}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-xs [@media(pointer:coarse)]:min-h-11" onClick={onEdit}>
            Where it is used
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 px-2 text-xs text-muted-foreground [@media(pointer:coarse)]:min-h-11"
            disabled={busy}
            onClick={() => setAsking(true)}
          >
            Disconnect
          </Button>
        </div>
      </div>
      <AlertDialog open={asking} onOpenChange={(open) => (!open && !busy ? setAsking(false) : undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect {memory.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Agents stop searching it here. Nothing at {memory.providerName} is deleted, and you can connect it again
              from its account.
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
    </Card>
  );
}
