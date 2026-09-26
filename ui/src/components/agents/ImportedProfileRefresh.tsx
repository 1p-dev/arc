import { useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { a2aImportedRefresh } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import { agentsMonitor } from "@/monitors/instances";

/**
 * Ask a shared agent's own installation for its card again.
 *
 * ON DEMAND, AND NEVER ON A TIMER. The operator's ruling of 2026-09-20 is that
 * the picture is imported and kept, so a background refresh would let a face
 * change after the person who approved it stopped looking. A button is the
 * authorisation: somebody here decided to look again.
 *
 * WHAT COMES BACK IS NOT ALWAYS NEW, and the two cases are told apart because
 * they mean different things to the person pressing it. A card that arrived is
 * what the other side is showing now. A card marked `fetched: false` is the one
 * this installation already had, kept deliberately: their box was unreachable,
 * and blanking a name the operator approved because somebody else's machine is
 * off would be the wrong answer to a temporary fault.
 *
 * THE ROSTER IS READ AGAIN HERE, because the roster is where the face lives.
 * A new picture is a new file under the same key, and what tells a browser so
 * is the `?v=` stamp on the roster row's avatar path. The runtime announces a
 * refresh that changed the name or the picture to every open page; this page
 * also reads the roster itself before it says "Up to date", so the face it
 * shows beside that toast is already the new one. Same as the avatar upload on
 * the agent's page: change the picture, then read the roster.
 */
export function ImportedProfileRefresh({
  localAgentId,
  className,
  onRefreshed,
}: {
  localAgentId: string;
  className?: string;
  /**
   * Told when a refresh has landed, so a surface holding its own copy of the
   * rows can read them again at once.
   *
   * A list on a fifteen-second beat would otherwise show the old card for most
   * of a minute after somebody pressed the button, which reads as the button
   * having done nothing. Called on the reachable and the unreachable case
   * alike: the second one still moves the row's own state.
   */
  onRefreshed?: () => void;
}) {
  const gateway = useGateway();
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    setBusy(true);
    try {
      const result = await a2aImportedRefresh(gateway, localAgentId);
      // Best effort, and never the reason a refresh that landed reads as failed.
      await agentsMonitor.refresh().catch(() => undefined);
      toast.success(
        result.card.fetched
          ? `Up to date. They call it ${result.card.displayName}.`
          : "Could not reach the installation that shares this agent, so what you see is what it last sent.",
      );
      onRefreshed?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button
      variant="outline"
      size="sm"
      className={className ?? "h-8 shrink-0 text-xs"}
      disabled={busy}
      onClick={() => void refresh()}
      data-a2a-profile-refresh={localAgentId}
      title="Ask the installation that shares this agent for its name, description and picture again."
    >
      {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
      Refresh card
    </Button>
  );
}
