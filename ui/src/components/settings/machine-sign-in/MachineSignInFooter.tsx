import { useState } from "react";
import { toast } from "sonner";
import { LogIn } from "lucide-react";
import { UsageBar } from "@/components/UsageBar";
import { SummaryWithChevron } from "@/components/settings/used-for/AccountUsedForPanel";
import { UsedForList, UsedForRowLine } from "@/components/settings/used-for/UsedForRows";
import type { ProviderUsageWindow } from "@/gateway/providerUsage";
import { useStartChat } from "@/hooks/useStartChat";
import {
  ANTIGRAVITY_SETUP_SKILL,
  antigravitySignInAgainPrompt,
  MACHINE_SIGN_IN_NO_QUOTA_LINE,
  machineUsageGroups,
  onlyHarnessLabel,
  type MachineSignInStatus,
} from "@/lib/machineSignIn";
import { cn } from "@/lib/utils";

/**
 * Under the Accounts row of a sign-in held on a computer (plan A-1126-42): its
 * usage, group by group with reset times, each bar saying what is LEFT (Frank,
 * 26 Nov 2026), or, with no reading (Google shares none), the line that says so; "Sign in again", which opens a chat with the assistant on the
 * antigravity-setup skill, since only Google's app on that computer can sign
 * in; and its Used for, one fixed row for the one harness it serves.
 */
export function MachineSignInFooter({
  profileId,
  accountName,
  status,
  computer,
  windows,
  onlyHarness,
}: {
  profileId: string;
  accountName: string;
  status: MachineSignInStatus;
  computer: string;
  windows: readonly ProviderUsageWindow[];
  /** The harness its Used for answer names; none while that answer has not come. */
  onlyHarness?: string;
}) {
  const startChat = useStartChat();
  const groups = machineUsageGroups(windows);
  const signInAgain = () =>
    void startChat({ prompt: antigravitySignInAgainPrompt(computer), skills: [ANTIGRAVITY_SETUP_SKILL] }).catch((err: unknown) =>
      toast.error(`Couldn't open the chat: ${err instanceof Error ? err.message : String(err)}`),
    );
  return (
    <div className="space-y-3 pb-1 pt-1" data-machine-sign-in-footer={profileId}>
      {groups.length > 0 ? (
        <div
          className="grid gap-4 rounded-lg bg-muted/40 px-3 py-2.5 [grid-template-columns:repeat(auto-fit,minmax(200px,1fr))]"
          data-machine-usage
        >
          {groups.map((group) => (
            <div key={group.title} className="min-w-0 space-y-2" data-machine-usage-group={group.title}>
              {group.title ? <p className="text-xs font-medium text-foreground">{group.title}</p> : null}
              {group.windows.map((window) => (
                <UsageBar key={window.label} label={window.span} percent={window.usedPercent} resetAt={window.resetAt} reads="left" />
              ))}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground" data-machine-usage-unshared>
          {MACHINE_SIGN_IN_NO_QUOTA_LINE}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={signInAgain}
          data-machine-sign-in-again
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11",
            status === "signed-in"
              ? "bg-card text-foreground shadow-surface hover:bg-accent"
              : "bg-primary text-primary-foreground hover:bg-primary/90",
          )}
        >
          <LogIn aria-hidden="true" className="h-3.5 w-3.5" />
          Sign in again
        </button>
        <span className="text-xs text-muted-foreground">
          {status === "signed-in"
            ? `Opens a chat with your assistant, on ${computer}.`
            : status === "needs-verifying"
              ? "Google wants you to verify the account in its app. Your assistant walks you through it."
              : `Google's sign-in has expired. Your assistant opens it again on ${computer}.`}
        </span>
      </div>
      {onlyHarness ? <OnlyHarnessUsedFor profileId={profileId} accountName={accountName} harness={onlyHarness} /> : null}
    </div>
  );
}

/**
 * The Used for of an account that serves one harness and nothing else: the runtime answers no rows and names the
 * harness (`providers.usedFor`'s `onlyHarness`), so the page draws one row for it, on and not switchable.
 */
export function OnlyHarnessUsedFor({ profileId, accountName, harness }: { profileId: string; accountName: string; harness: string }) {
  const [open, setOpen] = useState(false);
  const label = onlyHarnessLabel(harness);
  const bodyId = `used-for-${profileId}`;
  return (
    <div data-used-for={profileId} data-only-harness={harness} className="text-xs">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen(!open)}
        className="-mx-2 block w-[calc(100%+1rem)] rounded-lg px-2 py-1.5 text-left text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
      >
        <SummaryWithChevron text={`Used for ${label} only`} open={open} />
      </button>
      {open ? (
        <div id={bodyId}>
          <UsedForList label={`What ${accountName} is used for`}>
            <UsedForRowLine
              row={{ kind: "harness", phrase: "in_your_plan" }}
              label={`Use ${label}`}
              on
              disabled
              onChange={() => {}}
              accountName={accountName}
              note={`Your ${label} agents run on it, through Google's own app. Chat, images and the rest use your other accounts.`}
            />
          </UsedForList>
        </div>
      ) : null}
    </div>
  );
}
