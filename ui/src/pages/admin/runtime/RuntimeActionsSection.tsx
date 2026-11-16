import { useEffect, useRef, useState } from "react";
import { Check, DatabaseZap, Loader2, RotateCw } from "lucide-react";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow } from "@/components/settings/AdminSettingRow";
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
import { useGateway } from "@/gateway/hooks";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { cn } from "@/lib/utils";
import { useGatewayRestart } from "./useGatewayRestart";

/** How long "Flushed" stays on the button after a flush. */
const FLUSHED_SHOWN_MS = 2_500;

/**
 * Flush caches: `models.flushCaches` clears the model and provider caches (sign-in, catalogue, pricing) with no
 * restart. The button holds itself while the flush runs, turns its icon after 300 ms, and says Flushed for a moment.
 */
function FlushCachesRow() {
  const gateway = useGateway();
  const [state, setState] = useState<"idle" | "flushing" | "done">("idle");
  const turning = useDelayedTrue(state === "flushing", LOADER_DELAY_MS);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);

  const flush = () => {
    if (state === "flushing") return;
    setState("flushing");
    gateway
      ?.request("models.flushCaches", {})
      .catch(() => {})
      .finally(() => {
        setState("done");
        timer.current = window.setTimeout(() => setState("idle"), FLUSHED_SHOWN_MS);
      });
  };

  const Icon = turning ? Loader2 : state === "done" ? Check : DatabaseZap;
  return (
    <AdminSettingRow
      title="Flush caches"
      help="Clears the model and provider caches (sign-ins, the catalogue, prices). No restart: the runtime reads them again on the next request. Try it when models or providers look out of date."
      data-runtime-flush
      controlClassName="w-full sm:w-auto"
      control={() => (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={cn(ADMIN_ACTION_BUTTON_CLASS, "w-full sm:w-auto")}
          aria-disabled={state === "flushing"}
          onClick={flush}
        >
          <Icon className={cn("h-4 w-4", turning && "animate-spin")} aria-hidden="true" />
          {state === "done" ? "Flushed" : "Flush caches"}
        </Button>
      )}
    />
  );
}

/**
 * Restart runtime: a light restart (`gateway.restart`), the only one in the app. It asks first; the button says
 * Restarting until the connection has dropped and come back.
 */
function RestartRow() {
  const { restarting, restart } = useGatewayRestart();
  const [asking, setAsking] = useState(false);
  return (
    <>
      <AdminSettingRow
        title="Restart runtime"
        help="A light restart: the runtime reloads its configuration and reconnects. This page drops for a moment and comes back on its own, and chats carry on. Use it to pick up a config change or clear a passing glitch."
        data-runtime-restart
        controlClassName="w-full sm:w-auto"
        control={() => (
          <Button
            type="button"
            size="sm"
            variant="destructive"
            className={cn(ADMIN_ACTION_BUTTON_CLASS, "w-full sm:w-auto")}
            disabled={restarting}
            onClick={() => setAsking(true)}
          >
            <RotateCw className={cn("h-4 w-4", restarting && "animate-spin")} aria-hidden="true" />
            {restarting ? "Restarting…" : "Restart runtime"}
          </Button>
        )}
      />
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent data-assist-surface="Restart the runtime">
          <AlertDialogHeader>
            <AlertDialogTitle>Restart the runtime?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>
                  This is a <span className="font-medium text-foreground">light restart</span>. It restarts the runtime
                  process so it reconnects and reloads its configuration. The page disconnects briefly and reconnects
                  on its own, and chats resume once it is back.
                </p>
                <p>
                  It is much quicker than a full restart, which is what a platform update or support performs
                  (rebuilding the installation and restarting every service).
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              // No reload: the connection overlay covers the reconnect, and reloading flashed the page white. The
              // button says Restarting until the socket is back.
              onClick={restart}
            >
              <RotateCw className="h-4 w-4" aria-hidden="true" />
              Restart
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Restart and caches: the two things this page does to the runtime itself. */
export function RuntimeActionsSection() {
  return (
    <section aria-labelledby="runtime-actions-heading" data-runtime-actions className="space-y-4">
      <SectionHeader
        headingId="runtime-actions-heading"
        title="Restart and caches"
        testId="runtime-actions-header"
        description="What you can do to the runtime from here. Neither changes any setting."
      />
      <div className={SECTION_LIST_CLASS}>
        <FlushCachesRow />
        <RestartRow />
      </div>
    </section>
  );
}
