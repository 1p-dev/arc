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
import { CHIP_WARN } from "@/components/chat/model-picker/pickerStyles";
import { cn } from "@/lib/utils";
import { PoolPayerFacts } from "./PoolPayerFacts";

/** What the operator is asked to confirm: a pool outside the project's allowed pools, for this chat or agent. */
export type CrossPayerRequest = {
  poolName: string;
  payerSummary: string | null;
  /** The projects the pick is outside of: one for a chat, any number for an agent's pool. */
  projectNames: string[];
  /** The pools the project allows without asking, by name (for one project). */
  projectAllows: string[];
  /** For a pick outside several projects: what each allows. */
  projectAllowsBy?: ReadonlyArray<{ project: string; allows: readonly string[] }>;
  appliesTo: string;
  /** Optional title overriding the default chat cross-payer question (used when picking an agent's pool). */
  title?: string;
  /** Optional description overriding the default chat cross-payer line (used when picking an agent's pool). */
  description?: string;
};

function joinNames(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** "Example Org's allowed pools", "the allowed pools of Example Org and Studio", or the bare "this project's allowed pools". */
export function allowedPoolsOf(projectNames: readonly string[]): string {
  if (projectNames.length === 0) return "this project's allowed pools";
  if (projectNames.length === 1) return `${projectNames[0]}'s allowed pools`;
  return `the allowed pools of ${joinNames(projectNames)}`;
}

/**
 * The confirmation an operator's own pick of a pool outside the project's allowed pools raises (the plan's cross-payer
 * rule: switching pools changes whose accounts run and pay, so it is never silent). It names the pool, who pays, what
 * the project allows and what the pick covers, through `PoolPayerFacts`, the drawing the agent's `pool-assign` card
 * uses too. Nothing is written until Use is pressed; Cancel and Escape leave the chat as it was.
 */
export function CrossPayerPoolDialog({
  request,
  busy = false,
  onConfirm,
  onCancel,
}: {
  request: CrossPayerRequest | null;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <AlertDialog open={request !== null} onOpenChange={(open) => (!open && !busy ? onCancel() : undefined)}>
      <AlertDialogContent
        data-cross-payer-dialog
        className="relative overflow-hidden before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-[hsl(var(--tone-warning))]"
      >
        {request ? (
          <>
            <AlertDialogHeader>
              <div className="flex items-start gap-3 text-left">
                <span
                  aria-hidden
                  className={cn("mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]", CHIP_WARN)}
                >
                  <TriangleAlert className="h-5 w-5" />
                </span>
                <div className="min-w-0 space-y-1">
                  <AlertDialogTitle className="text-base leading-6">
                    {request.title ?? `Use ${request.poolName} outside ${allowedPoolsOf(request.projectNames)}?`}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {request.description ??
                      "Switching pools changes whose accounts run and pay for turns in this scope."}
                  </AlertDialogDescription>
                </div>
              </div>
            </AlertDialogHeader>
            <PoolPayerFacts
              poolName={request.poolName}
              payerSummary={request.payerSummary}
              projectAllows={request.projectAllows}
              projectAllowsBy={request.projectAllowsBy}
              appliesTo={request.appliesTo}
            />
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy} data-cross-payer-cancel>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={busy}
                data-cross-payer-confirm
                onClick={(event) => {
                  // Keep the dialog up until the write answers: a failed write must not look like a made choice.
                  event.preventDefault();
                  onConfirm();
                }}
              >
                Use {request.poolName}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        ) : null}
      </AlertDialogContent>
    </AlertDialog>
  );
}
