import { useState } from "react";
import { AddProviderButton } from "@/components/add-account/AddProviderButton";
import { Button } from "@/components/ui/button";
import { useMemoryAccounts, type ConnectedMemory, type MemoryAccount } from "@/gateway/memoryAccountsApi";
import { ConnectAgainMemories } from "./ConnectAgainMemories";
import { ConnectedMemorySheet } from "./ConnectedMemorySheet";
import { ConnectMemorySheet } from "./ConnectMemorySheet";

/**
 * What the Memories page needs to manage the memories connected from an account, which it lists
 * with its own Memory Spaces (memory-space-providers, section 03; Frank, 17 Nov 2026: one list):
 * the card an entry opens, the sheet that changes where one is used, the memories kept to be
 * connected again (`ConnectAgainMemories`), and under the list the two ways to add, **Connect a memory from <account>** for each account that can and **Add a memory
 * provider**, which opens the Add an account dialog on its Memory group.
 */
export function ConnectedMemoryManager({
  opened,
  onCloseOpened,
  projectName,
}: {
  /** The memory whose card is open; null when none is. */
  opened: ConnectedMemory | null;
  onCloseOpened: () => void;
  projectName: (id: string) => string;
}) {
  const { data, refresh } = useMemoryAccounts();
  const [editing, setEditing] = useState<ConnectedMemory | null>(null);
  const [connectingFrom, setConnectingFrom] = useState<MemoryAccount | null>(null);
  const connectable = (data?.accounts ?? []).filter((account) => account.connectsSpaces);
  const editingAccount = editing ? data?.accounts.find((account) => account.id === editing.account.id) : undefined;
  return (
    <section aria-label="Add a memory from an account" className="space-y-2" data-connected-memories>
      <ConnectAgainMemories
        memories={data?.connectAgain ?? []}
        projectName={projectName}
        onChanged={() => void refresh()}
      />
      <p className="text-xs text-muted-foreground">
        A space kept by a memory account joins this list once you connect it to your projects. Agents then search it
        beside your Memory Spaces.
      </p>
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
      <ConnectedMemorySheet
        memory={opened}
        projectName={projectName}
        onClose={onCloseOpened}
        onEdit={(memory) => {
          onCloseOpened();
          setEditing(memory);
        }}
        onChanged={() => void refresh()}
      />
      <ConnectMemorySheet account={connectingFrom} onClose={() => setConnectingFrom(null)} onConnected={() => void refresh()} />
      <ConnectMemorySheet
        account={editing && editingAccount ? editingAccount : null}
        memory={editing}
        onClose={() => setEditing(null)}
        onConnected={() => void refresh()}
      />
    </section>
  );
}
