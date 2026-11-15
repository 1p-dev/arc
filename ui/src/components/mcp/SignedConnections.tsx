import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertCircle, Plus, ShieldCheck, Unplug } from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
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
import { Button, buttonVariants } from "@/components/ui/button";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Skeleton } from "@/components/ui/skeleton";
import { SignedConnectionRow } from "@/components/mcp/SignedConnectionRow";
import { SignedDestinationForm } from "@/components/mcp/SignedDestinationForm";
import { SignedIdentity } from "@/components/mcp/SignedIdentity";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import {
  callSignedRequests,
  destinationInput,
  SIGNED_REQUESTS_METHODS,
  type SignedRequestDestination,
  type SignedRequestDestinationInput,
  type SignedRequestsStatus,
} from "@/lib/signed-requests";
import { cn } from "@/lib/utils";
import { SIGNED_ACTION_BUTTON_CLASS, SIGNED_DIALOG_CONTROL_CLASS } from "./signed-connection-classes";

/**
 * Signed connections, the MCP page's tab of that name: the services this
 * installation signs in to with its own Ed25519 identity, so no key or token
 * is shared, each with the MCP server bound to it, whose tools reach the
 * agents. First the services, each a row with its state, origin, signed paths
 * and server; then this installation's key ID and public key, which are
 * public and are what the operator gives the service (Meme links them with
 * `meme-admin instance link`). Adding and editing happen in the tab: Add
 * opens the form at the top of the list and Edit opens its row in place, one
 * form at a time, and focus goes back to the button that opened it. Each
 * write answers the whole status, which is drawn as it comes.
 */

/** Which form is open: a new connection's, or the one editing a row. */
type OpenForm = { mode: "add" } | { mode: "edit"; id: string } | null;

/** The open form's surface: the raised tier, since it is the one thing being worked on. */
const FORM_SURFACE_CLASS = "rounded-xl bg-card px-4 py-5 shadow-raised sm:px-5";

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

type WriteMethod = typeof SIGNED_REQUESTS_METHODS.set | typeof SIGNED_REQUESTS_METHODS.remove;

/** The shape of what is coming, shown only once a read has lasted 300 ms (ui-design). */
function SignedConnectionsSkeleton() {
  return (
    <div className="space-y-6" data-signed-skeleton>
      <span className="sr-only" role="status">
        Loading signed connections
      </span>
      <div className={SECTION_LIST_CLASS} aria-hidden="true">
        {[0, 1].map((row) => (
          <div key={row} className="space-y-2 px-4 py-4 sm:px-5">
            <Skeleton className="h-4 w-32 rounded-md" />
            <Skeleton className="h-3 w-56 max-w-full rounded-md" />
            <Skeleton className="h-3 w-72 max-w-full rounded-md" />
          </div>
        ))}
      </div>
      <div className="space-y-3" aria-hidden="true">
        <Skeleton className="h-5 w-48 rounded-md" />
        <div className={SECTION_LIST_CLASS}>
          {[0, 1].map((row) => (
            <div key={row} className="space-y-1.5 px-4 py-3 sm:px-5">
              <Skeleton className="h-3 w-16 rounded-md" />
              <Skeleton className="h-3 w-80 max-w-full rounded-md" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function SignedConnections() {
  const gw = useGateway();
  const connected = useGatewayStatus().status === "connected";
  const [status, setStatus] = useState<SignedRequestsStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [form, setForm] = useState<OpenForm>(null);
  // Where the focus goes once the form closes: the button that opened it, or a new connection's row.
  const returnFocus = useRef<{ to: "add" } | { to: "row"; id: string } | null>(null);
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
  }, [gw, connected, attempt]);

  useEffect(() => {
    const target = returnFocus.current;
    if (form || !target) return;
    returnFocus.current = null;
    if (target.to === "add") {
      document.querySelector<HTMLElement>("[data-signed-add]")?.focus();
      return;
    }
    // Compared as a value rather than spliced into a selector, so an id never has to be escaped.
    const row = Array.from(document.querySelectorAll("[data-signed-destination]")).find(
      (element) => element.getAttribute("data-signed-destination") === target.id,
    );
    row?.querySelector<HTMLElement>("[data-signed-edit]")?.focus();
  }, [form]);

  const openForm = (next: Exclude<OpenForm, null>) => {
    returnFocus.current = next.mode === "add" ? { to: "add" } : { to: "row", id: next.id };
    setForm(next);
  };
  const closeForm = () => setForm(null);

  const loading = connected && !status && !loadError;
  const showSkeleton = useDelayedTrue(loading, LOADER_DELAY_MS);

  const retry = () => {
    setLoadError(null);
    setAttempt((count) => count + 1);
  };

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
    // A new connection's row is the place to land; an edited one's Edit is back in its row.
    if (form?.mode === "add") returnFocus.current = { to: "row", id: input.id };
    setForm(null);
  };

  const remove = async (destination: SignedRequestDestination) => {
    if (await write(destination.id, SIGNED_REQUESTS_METHODS.remove, { id: destination.id })) {
      toast.success(`Removed ${destination.label}`);
    }
    setRemoving(null);
  };

  const count = status?.destinations.length ?? 0;
  const addButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={SIGNED_ACTION_BUTTON_CLASS}
      onClick={() => openForm({ mode: "add" })}
      data-signed-add
    >
      <Plus aria-hidden="true" />
      Add connection
    </Button>
  );

  let body: ReactNode = null;
  if (status) {
    const canSign = !("unavailable" in status.instance);
    const profiles = status.profiles ?? [];
    body = (
      <>
        {form?.mode === "add" ? (
          <div className={FORM_SURFACE_CLASS} data-assist-surface="Admin › MCP › Signed connection">
            <SignedDestinationForm editing={null} profiles={profiles} onSave={save} onCancel={closeForm} />
          </div>
        ) : null}
        {count === 0 ? (
          form?.mode === "add" ? null : (
            <EmptyState
              icon={ShieldCheck}
              title="No signed connections yet"
              description="Add a service such as Meme. This installation then signs its requests to it, and the tools of its MCP server reach your agents."
              action={addButton}
              className="py-8"
            />
          )
        ) : (
          <ul className={SECTION_LIST_CLASS} aria-label="Signed connections">
            {status.destinations.map((destination) =>
              form?.mode === "edit" && form.id === destination.id ? (
                // The row opens in place: the same place in the list, now its form.
                <li
                  key={destination.id}
                  className="bg-[color-mix(in_srgb,hsl(var(--muted))_45%,hsl(var(--card)))] px-4 py-5 first:rounded-t-xl last:rounded-b-xl sm:px-5"
                  data-signed-destination={destination.id}
                  data-assist-surface="Admin › MCP › Signed connection"
                >
                  <SignedDestinationForm editing={destination} profiles={profiles} onSave={save} onCancel={closeForm} />
                </li>
              ) : (
                <SignedConnectionRow
                  key={destination.id}
                  destination={destination}
                  canSign={canSign}
                  busy={busy === destination.id}
                  onToggle={(enabled) =>
                    void write(destination.id, SIGNED_REQUESTS_METHODS.set, { ...destinationInput(destination), enabled })
                  }
                  onEdit={() => openForm({ mode: "edit", id: destination.id })}
                  onRemove={() => setRemoving(destination)}
                />
              ),
            )}
          </ul>
        )}
        <SignedIdentity instance={status.instance} />
      </>
    );
  } else if (loadError) {
    body = (
      <EmptyState
        icon={AlertCircle}
        title="Signed connections could not be read"
        description={<span role="alert">{loadError}</span>}
        action={
          <Button type="button" variant="outline" size="sm" className={SIGNED_ACTION_BUTTON_CLASS} onClick={retry}>
            Try again
          </Button>
        }
        className="py-8"
      />
    );
  } else if (!connected) {
    body = (
      <EmptyState
        icon={Unplug}
        title="Not connected"
        description="Signed connections show once this page is connected to Player One again."
        className="py-8"
      />
    );
  } else if (showSkeleton) {
    body = <SignedConnectionsSkeleton />;
  }

  return (
    <section
      id="signed-connections"
      aria-labelledby="signed-connections-title"
      className="scroll-mt-24 space-y-6"
      data-assist-surface="Admin › MCP › Signed connections"
      data-signed-connections
    >
      <SectionHeader
        headingId="signed-connections-title"
        testId="signed-connections-header"
        title="Signed connections"
        count={count > 0 ? <SectionCount value={count} label={count === 1 ? "service" : "services"} /> : undefined}
        description="Services this installation signs in to with its own identity, so no key or token is shared. A service’s MCP server gives its tools to your agents."
        // The empty state offers the same action, so the header leaves it out until there is a first service
        // (ui-design), and while the add form is open, which it would only repeat.
        actions={count > 0 && form?.mode !== "add" ? addButton : undefined}
      />

      {body}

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
              {removing?.mcpServers.length ? ", and its MCP server is removed with it, so its tools leave your agents." : "."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2 sm:gap-0">
            <AlertDialogCancel disabled={busy !== null} className={cn("mt-0", SIGNED_DIALOG_CONTROL_CLASS)}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busy !== null}
              className={cn(buttonVariants({ variant: "destructive" }), SIGNED_DIALOG_CONTROL_CLASS)}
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
