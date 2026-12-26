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
import {
  AGENT_TYPE_CHANGE_COPY,
  type ChangeableAgentType,
  KEEPS_WHEN_TOOLS_ARE_REPLACED,
} from "@/lib/agentTypeChange";

/** The question the Tools page asks before an agent changes type: what it loses and keeps. */
export function AgentTypeDialog({
  open,
  onOpenChange,
  agentName,
  to,
  currentLabel,
  fromOtherGroup,
  replacesCustomTools,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentName: string;
  to: ChangeableAgentType;
  /** The type it has now, as the picker names it. */
  currentLabel: string;
  /** It is neither a worker nor a coding agent now, so it leaves its group's own tools and skills too. */
  fromOtherGroup: boolean;
  /** Its tools were written by hand, and the type's replace them. */
  replacesCustomTools: boolean;
  onConfirm: () => void;
}) {
  const copy = AGENT_TYPE_CHANGE_COPY[to];
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Make {agentName} {copy.noun}?
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-left">
              <p>{copy.intro}</p>
              {replacesCustomTools ? (
                <p>This replaces its custom tools. It may gain much broader tool access.</p>
              ) : null}
              <div>
                <p className="font-medium text-foreground">{copy.difference.heading}</p>
                <p>
                  {fromOtherGroup ? `The ${currentLabel} group's own tools and skills. ` : null}
                  {copy.difference.text}
                </p>
              </div>
              <div>
                <p className="font-medium text-foreground">It keeps</p>
                <p>{replacesCustomTools ? KEEPS_WHEN_TOOLS_ARE_REPLACED : copy.keeps}</p>
              </div>
              <p>{copy.when}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep as {currentLabel}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>Make it {copy.noun}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
