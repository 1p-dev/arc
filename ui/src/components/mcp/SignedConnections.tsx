import { useEffect, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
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
import { Switch } from "@/components/ui/switch";
import { CopyBlock } from "@/components/mcp/HarnessSetup";
import { SignedDestinationDialog } from "@/components/mcp/SignedDestinationDialog";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  callSignedRequests,
  destinationInput,
  SIGNED_REQUESTS_METHODS,
  type SignedRequestDestination,
  type SignedRequestDestinationInput,
  type SignedRequestsInstance,
  type SignedRequestsStatus,
} from "@/lib/signed-requests";

/**
 * Signed connections, on the MCP page: the services this installation signs in
 * to with its own Ed25519 identity, so no key or token is shared. Its key id
 * and public key are public, and are what the operator gives the service
 * (Meme links them with `meme-admin instance link`). Each write answers the
 * whole status, which is drawn as it comes.
 */

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

type WriteMethod = typeof SIGNED_REQUESTS_METHODS.set | typeof SIGNED_REQUESTS_METHODS.remove;

function InstanceIdentity({ instance }: { instance: SignedRequestsInstance }) {
  if ("unavailable" in instance) {
    return (
      <Notice tone="warning" accent compact data-signed-identity="unavailable">
        <NoticeText>This installation&rsquo;s identity could not be read, so it cannot sign requests.</NoticeText>
      </Notice>
    );
  }
  return (
    <div className="space-y-2" data-signed-identity>
      <p className="text-xs text-muted-foreground">
        Give both to the service so it can link this installation to your account. Neither is a secret.
      </p>
      <CopyBlock label="Key ID" text={instance.keyId} copyWhat="Key ID" wrap />
      <CopyBlock label="Public key" text={instance.publicKey} copyWhat="Public key" wrap />
    </div>
  );
}

function DestinationRow({
  destination,
  busy,
  onToggle,
  onEdit,
  onRemove,
}: {
  destination: SignedRequestDestination;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { label, origin, pathPrefixes, mcpServers } = destination;
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:gap-4" data-signed-destination={destination.id}>
      <div className="min-w-0 flex-1 space-y-0.5 text-xs text-muted-foreground">
        <div className="text-sm font-medium text-foreground">{label}</div>
        <div className="break-all font-mono">{origin}</div>
        <div>
          Paths{" "}
          {pathPrefixes.map((prefix, index) => (
            <span key={prefix}>
              {index > 0 ? ", " : null}
              <code className="font-mono text-foreground">{prefix}</code>
            </span>
          ))}
        </div>
        {mcpServers.map((server) => (
          <div key={server.name} className="break-all" data-signed-mcp-server={server.name}>
            MCP server <code className="font-mono text-foreground">{server.url}</code>
          </div>
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Switch
          checked={destination.enabled}
          disabled={busy}
          onCheckedChange={onToggle}
          aria-label={`${label} enabled`}
          className="mr-2"
        />
        <Button variant="ghost" size="sm" className="h-8 text-xs" disabled={busy} onClick={onEdit} aria-label={`Edit ${label}`}>
          <Pencil aria-hidden="true" />
          Edit
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-8 text-xs"
          disabled={busy}
          onClick={onRemove}
          aria-label={`Remove ${label}`}
        >
          <Trash2 aria-hidden="true" />
          Remove
        </Button>
      </div>
    </li>
  );
}

export function SignedConnections() {
  const gw = useGateway();
  const connected = useGatewayStatus().status === "connected";
  const [status, setStatus] = useState<SignedRequestsStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ open: boolean; editing: SignedRequestDestination | null }>({ open: false, editing: null });
  const [removing, setRemoving] = useState<SignedRequestDestination | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!connected) return;
    let live = true;
    callSignedRequests(gw, SIGNED_REQUESTS_METHODS.status)
      .then((next) => {
        if (!live) return;
        setStatus(next);
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (live) setLoadError(messageOf(err));
      });
    return () => {
      live = false;
    };
  }, [gw, connected]);

  /** A write from a row: the switch or Remove. A refusal is a toast, since there is no form to show it in. */
  const write = async (id: string, method: WriteMethod, params: Record<string, unknown>) => {
    setBusy(id);
    try {
      setStatus(await callSignedRequests(gw, method, params));
      return true;
    } catch (err) {
      toast.error(messageOf(err));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const save = async (input: SignedRequestDestinationInput) => {
    // The dialog shows a refusal itself, so this throws rather than toasts.
    setStatus(await callSignedRequests(gw, SIGNED_REQUESTS_METHODS.set, input));
    toast.success(`Saved ${input.label}`);
    setDialog({ open: false, editing: null });
  };

  const remove = async (destination: SignedRequestDestination) => {
    if (await write(destination.id, SIGNED_REQUESTS_METHODS.remove, { id: destination.id })) {
      toast.success(`Removed ${destination.label}`);
    }
    setRemoving(null);
  };

  return (
    <section
      aria-labelledby="signed-connections-title"
      className="space-y-4 border-t border-border pt-6"
      data-assist-surface="Admin › MCP › Signed connections"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="signed-connections-title" className="text-base font-semibold">
            Signed connections
          </h2>
          <p className="text-xs text-muted-foreground">
            Services this installation signs in to with its own identity, so no key or token is shared.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="h-8 shrink-0 text-xs"
          disabled={!status}
          onClick={() => setDialog({ open: true, editing: null })}
        >
          <Plus aria-hidden="true" />
          Add
        </Button>
      </div>

      {loadError ? (
        <Notice tone="danger" accent compact role="alert">
          <NoticeText>{loadError}</NoticeText>
        </Notice>
      ) : null}
      {!status && !loadError ? <p className="text-xs text-muted-foreground">Loading&hellip;</p> : null}

      {status ? (
        <>
          <InstanceIdentity instance={status.instance} />
          {status.destinations.length === 0 ? (
            <p className="text-xs text-muted-foreground">No signed connections yet.</p>
          ) : (
            <ul className="divide-y divide-border border-y border-border" aria-label="Signed connections">
              {status.destinations.map((destination) => (
                <DestinationRow
                  key={destination.id}
                  destination={destination}
                  busy={busy === destination.id}
                  onToggle={(enabled) =>
                    void write(destination.id, SIGNED_REQUESTS_METHODS.set, { ...destinationInput(destination), enabled })
                  }
                  onEdit={() => setDialog({ open: true, editing: destination })}
                  onRemove={() => setRemoving(destination)}
                />
              ))}
            </ul>
          )}
        </>
      ) : null}

      <SignedDestinationDialog
        open={dialog.open}
        editing={dialog.editing}
        profiles={status?.profiles ?? []}
        onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
        onSave={save}
      />

      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setRemoving(null);
        }}
      >
        <AlertDialogContent data-assist-surface="Admin › MCP › Remove signed connection">
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.label}?</AlertDialogTitle>
            <AlertDialogDescription>
              This installation stops signing requests to {removing?.origin}
              {removing?.mcpServers.length ? ", and its MCP server is removed with it." : "."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy !== null}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy !== null}
              onClick={(event) => {
                event.preventDefault();
                if (removing) void remove(removing);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
