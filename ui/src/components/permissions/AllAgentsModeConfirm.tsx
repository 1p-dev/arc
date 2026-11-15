import { TriangleAlert } from "lucide-react";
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
import { Notice, NoticeText } from "@/components/ui/notice";
import { PERMISSION_MODE_DESCRIPTIONS, PERMISSION_MODE_LABELS } from "@/lib/permissionModes";
import { cn } from "@/lib/utils";
import { listNames, SKIPPED_REASON, type AllAgentsModePlan } from "./all-agents-mode";

function agentCount(count: number): string {
  return `${count} ${count === 1 ? "agent" : "agents"}`;
}

/** "Runs anything without asking." as the second half of "Everything: runs anything without asking." */
const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * The yes before a level reaches every agent: how many agents change and who they are, what the level allows, who is
 * left out and why. Everything gets the stronger warning, in the operator's red (a choice they make, ui-design), with
 * the button in the same red. Nothing is written until the operator says yes; Cancel changes nothing.
 */
export function AllAgentsModeConfirm({
  plan,
  onCancel,
  onConfirm,
}: {
  plan: AllAgentsModePlan | null;
  onCancel: () => void;
  onConfirm: (plan: AllAgentsModePlan) => void;
}) {
  const label = plan ? PERMISSION_MODE_LABELS[plan.mode] : "";
  const everything = plan?.mode === "everything";
  return (
    <AlertDialog open={plan !== null} onOpenChange={(open) => (open ? null : onCancel())}>
      <AlertDialogContent data-all-agents-confirm data-assist-surface="Chat settings › Security › Set for all agents">
        {plan ? (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{`Set ${label} for all agents?`}</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-2">
                  <p>
                    {`${label}: ${lowerFirst(PERMISSION_MODE_DESCRIPTIONS[plan.mode])} `}
                    {plan.changing.length > 0
                      ? `${agentCount(plan.changing.length)} change to it (${listNames(plan.changing)}), and agents made later start on it too.`
                      : `Every agent already runs under it; agents made later will start on it too.`}
                  </p>
                  {plan.keepsBlocked ? <p>Programs blocked on an agent&apos;s Permissions page stay blocked.</p> : null}
                  {plan.skipped.length > 0 ? (
                    <p data-all-agents-skipped>
                      {`Left as they are: ${plan.skipped.map(({ name, surface }) => `${name} (${SKIPPED_REASON[surface]})`).join(", ")}.`}
                    </p>
                  ) : null}
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            {everything ? (
              <Notice tone="danger" accent data-all-agents-everything-warning>
                <TriangleAlert aria-hidden="true" />
                <NoticeText>
                  {`${plan.governedCount === 1 ? "The agent" : `All ${agentCount(plan.governedCount)}`} will run any command on this computer without asking you first, with no approval cards. Choose this only if you trust every agent with this computer.`}
                </NoticeText>
              </Notice>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => onConfirm(plan)}
                className={cn(everything && "bg-destructive text-destructive-foreground hover:bg-destructive/90")}
              >
                {`Set ${label} for all`}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        ) : null}
      </AlertDialogContent>
    </AlertDialog>
  );
}
