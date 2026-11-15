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
import { listNames, SKIPPED_REASON, type DefaultModePlan } from "./default-mode";

function agentCount(count: number): string {
  return `${count} ${count === 1 ? "agent" : "agents"}`;
}

/** "Runs anything without asking." as the second half of "Everything: runs anything without asking." */
const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * The yes before a level becomes the default for all agents: what the level allows, which agents follow the default
 * and change with it, which keep a level of their own, and who is left out and why. Everything gets the stronger
 * warning, in the operator's red (a choice they make, ui-design), with the button in the same red. Nothing is written
 * until the operator says yes; Cancel changes nothing.
 */
export function DefaultModeConfirm({
  plan,
  onCancel,
  onConfirm,
}: {
  plan: DefaultModePlan | null;
  onCancel: () => void;
  onConfirm: (plan: DefaultModePlan) => void;
}) {
  const label = plan ? PERMISSION_MODE_LABELS[plan.mode] : "";
  const everything = plan?.mode === "everything";
  return (
    <AlertDialog open={plan !== null} onOpenChange={(open) => (open ? null : onCancel())}>
      <AlertDialogContent data-default-mode-confirm data-assist-surface="Chat settings › Security › Default for all agents">
        {plan ? (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{`Make ${label} the default for all agents?`}</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-2">
                  <p>
                    {`${label}: ${lowerFirst(PERMISSION_MODE_DESCRIPTIONS[plan.mode])} `}
                    {plan.changing.length > 0
                      ? `${agentCount(plan.changing.length)} ${plan.changing.length === 1 ? "follows" : "follow"} the default and ${plan.changing.length === 1 ? "changes" : "change"} to it (${listNames(plan.changing)}), and agents made later start on it.`
                      : "No agent that follows the default changes; agents made later start on it."}
                  </p>
                  {plan.keeping.length > 0 ? (
                    <p data-default-mode-keeping>
                      {`Keep their own level: ${plan.keeping.map(({ name, mode }) => `${name} (${PERMISSION_MODE_LABELS[mode]})`).join(", ")}.`}
                    </p>
                  ) : null}
                  {plan.keepsBlocked ? <p>Programs blocked on an agent&apos;s Permissions page stay blocked.</p> : null}
                  {plan.skipped.length > 0 ? (
                    <p data-default-mode-skipped>
                      {`Left as they are: ${plan.skipped.map(({ name, surface }) => `${name} (${SKIPPED_REASON[surface]})`).join(", ")}.`}
                    </p>
                  ) : null}
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            {everything ? (
              <Notice tone="danger" accent data-default-mode-everything-warning>
                <TriangleAlert aria-hidden="true" />
                <NoticeText>
                  {`${plan.changing.length > 0 ? `${plan.changing.length === 1 ? "That agent" : `Those ${agentCount(plan.changing.length)}`}, and every agent made later,` : "Every agent made later"} will run any command on this computer without asking you first, with no approval cards. Choose this only if you trust them with this computer.`}
                </NoticeText>
              </Notice>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => onConfirm(plan)}
                className={cn(everything && "bg-destructive text-destructive-foreground hover:bg-destructive/90")}
              >
                {`Make ${label} the default`}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        ) : null}
      </AlertDialogContent>
    </AlertDialog>
  );
}
