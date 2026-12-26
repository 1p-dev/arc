import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ChangeVoiceDialog } from "./ChangeVoiceDialog";
import type { AgentVoiceNow } from "./useAgentVoiceNow";

/** Change: opens the one list of voices, over whatever it is pressed on. */
export function ChangeVoiceButton({
  agentName,
  now,
  onOpen,
}: {
  agentName: string;
  now: AgentVoiceNow;
  onOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`Change ${agentName}’s voice`}
        className="h-8 text-xs [@media(pointer:coarse)]:min-h-11"
        onClick={() => {
          onOpen?.();
          setOpen(true);
        }}
      >
        Change
      </Button>
      <ChangeVoiceDialog agentName={agentName} now={now} open={open} onOpenChange={setOpen} />
    </>
  );
}
