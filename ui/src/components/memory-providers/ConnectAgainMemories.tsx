import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { memoryAccountsApi, type ConnectAgainMemory } from "@/gateway/memoryAccountsApi";
import { useGateway } from "@/gateway/hooks";

/**
 * The memories kept with their places but used by nothing until they are connected again from
 * their account: after a full restore (their index record stays with the instance they came from),
 * or when their account went. **Connect again** connects the space from its account, which keeps the
 * places it had; **Remove** forgets it and its places. The agent's equivalent is `memory_accounts`
 * (list's `connectAgain`, then `connect` with the account and the space, or `disconnect`).
 */
export function ConnectAgainMemories({
  memories,
  projectName,
  onChanged,
}: {
  memories: ConnectAgainMemory[];
  projectName: (id: string) => string;
  onChanged: () => void;
}) {
  const gateway = useGateway();
  const [busy, setBusy] = useState<string | null>(null);
  if (memories.length === 0) return null;

  const run = async (memory: ConnectAgainMemory, work: () => Promise<unknown>, done: string) => {
    setBusy(memory.id);
    try {
      await work();
      toast.success(done);
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-label="Memories to connect again" className="space-y-2" data-connect-again-memories>
      <h2 className="text-sm font-semibold">Connect again</h2>
      <p className="text-xs text-muted-foreground">
        These memories kept their places here, but nothing searches or saves to them until they are connected again
        from their account.
      </p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {memories.map((memory) => {
          const account = memory.account;
          const places = [
            ...(memory.everyProject ? ["every project"] : []),
            ...memory.projectIds.map(projectName),
          ].join(", ");
          return (
            <Card key={memory.id} className="flex flex-col gap-2 rounded-2xl p-4" data-connect-again-memory={memory.id}>
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold">{memory.name}</h3>
                <p className="text-[11px] text-muted-foreground">
                  {memory.providerName}
                  {account ? `, from ${account.name}` : ", its account is not here"}
                </p>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">{memory.step}</p>
              {places ? <p className="truncate text-[11px] text-muted-foreground">Kept for: {places}</p> : null}
              <div className="mt-auto flex flex-wrap gap-2">
                {account ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy !== null}
                    className="[@media(pointer:coarse)]:min-h-11"
                    onClick={() =>
                      void run(
                        memory,
                        () => memoryAccountsApi.connectAgain(gateway, { account: account.id, space: memory.space }),
                        `Connected ${memory.name} again.`,
                      )
                    }
                  >
                    Connect again
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busy !== null}
                  className="[@media(pointer:coarse)]:min-h-11"
                  onClick={() =>
                    void run(memory, () => memoryAccountsApi.disconnect(gateway, memory.id), `Removed ${memory.name}.`)
                  }
                >
                  Remove
                </Button>
              </div>
            </Card>
          );
        })}
      </div>
    </section>
  );
}
