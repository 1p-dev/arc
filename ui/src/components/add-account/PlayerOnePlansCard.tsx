/**
 * The Player One Provider card in Add an account's connect step (A-1201-11). On open, and on Check again, it asks the
 * runtime which AI plans this install's Player One identity gives it (`providers.plans.check`), which also brings the
 * plan accounts in line, and shows one of: checking, the plans found, none, can't reach, or not on Player One Cloud
 * (no plan source: the key form instead). Nothing retries by itself. "Use this plan" brings back a plan the operator
 * removed (`providers.plans.use`), whose answer is a check's too.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { CHIP_AGENTIC, CHIP_BASE, CHIP_NEUTRAL, CHIP_WARN } from "@/components/chat/model-picker/pickerStyles";
import { useGateway } from "@/gateway/hooks";
import { useProviderUsage } from "@/gateway/jobsApi";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { cn } from "@/lib/utils";
import { planUsageLine, plansStateOf, type PlanPill, type PlanRow, type PlansState } from "./playerOnePlans";

const PILL: Record<PlanPill, { label: string; tone: string }> = {
  "in-use": { label: "In use", tone: CHIP_AGENTIC },
  available: { label: "Available", tone: CHIP_NEUTRAL },
  "used-up": { label: "Used up", tone: CHIP_WARN },
};

export function PlayerOnePlansCard({ onDone, onUseKey }: { onDone: () => void; onUseKey?: () => void }) {
  const gw = useGateway();
  const gwRef = useRef(gw);
  gwRef.current = gw;
  const requestSeqRef = useRef(0);
  const [state, setState] = useState<PlansState>({ kind: "checking" });
  const [using, setUsing] = useState<string | null>(null);
  const { data: usage } = useProviderUsage();

  const ask = useCallback(async (method: string, params: Record<string, unknown>): Promise<boolean> => {
    const seq = ++requestSeqRef.current;
    let next: PlansState;
    try {
      const res = await gwRef.current.request(method, params);
      next = res?.ok ? plansStateOf(res.payload) : { kind: "unreachable" };
    } catch {
      next = { kind: "unreachable" };
    }
    if (requestSeqRef.current !== seq) {
      return false;
    }
    setState(next);
    return true;
  }, []);

  const check = useCallback(() => {
    setUsing(null);
    setState({ kind: "checking" });
    void ask("providers.plans.check", {});
  }, [ask]);

  const usePlan = useCallback(
    async (planId: string) => {
      setUsing(planId);
      const applied = await ask("providers.plans.use", { planId });
      if (applied) {
        setUsing(null);
      }
    },
    [ask],
  );

  useEffect(() => {
    check();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [check]);

  const snapshotOf = (profileId: string): ProviderUsageSnapshot | undefined =>
    usage?.providers.find((snapshot) => snapshot.profileId === profileId);

  return (
    <div className="flex min-h-full flex-col" data-player-one-plans={state.kind}>
      <section className="rounded-xl bg-card p-5 shadow-surface">
        {/* The connect step's header above names the provider and says Frank's line: the card starts at its state. */}
        <div>
          {state.kind === "checking" ? (
            <p role="status" className="flex items-center gap-2.5 py-3 text-sm text-muted-foreground">
              <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
              Checking your Player One plans…
            </p>
          ) : state.kind === "found" ? (
            <div>
              <p className="text-sm text-foreground">Your Player One account includes:</p>
              <ul className="mt-3 divide-y divide-border overflow-hidden rounded-lg shadow-[inset_0_0_0_1px_hsl(var(--border))]">
                {state.plans.map((plan) => (
                  <PlanItem
                    key={plan.id}
                    plan={plan}
                    usageLine={plan.account === "connected" ? planUsageLine(snapshotOf(plan.profileId)) : undefined}
                    using={using}
                    onUse={usePlan}
                  />
                ))}
              </ul>
            </div>
          ) : state.kind === "none" ? (
            <div className="space-y-4">
              <p className="text-sm text-foreground">No AI plan comes with this install yet.</p>
              <div className="flex gap-2">
                {state.plansUrl ? (
                  <Button type="button" variant="outline" size="sm" asChild>
                    <a href={state.plansUrl} target="_blank" rel="noopener noreferrer">
                      See plans
                    </a>
                  </Button>
                ) : null}
                <Button type="button" variant="outline" size="sm" onClick={check}>
                  Check again
                </Button>
              </div>
            </div>
          ) : state.kind === "unreachable" ? (
            <div className="space-y-4">
              <p role="alert" className="text-sm text-foreground">
                Couldn't reach Player One just now. Nothing else is affected.
              </p>
              <Button type="button" variant="outline" size="sm" onClick={check}>
                Check again
              </Button>
            </div>
          ) : onUseKey ? (
            <div className="space-y-4">
              <p className="text-sm text-foreground">Player One Provider comes with Player One Cloud. Have a Player One key?</p>
              <Button type="button" variant="outline" size="sm" onClick={onUseKey}>
                Connect with a key
              </Button>
            </div>
          ) : (
            <p className="text-sm text-foreground">
              Player One AI comes with Player One Cloud. There is nothing to set up here.
            </p>
          )}
        </div>
      </section>
      <div className="flex-1" />
      <DialogFooter className="mt-6 shrink-0 gap-2 sm:gap-0">
        {state.kind === "found" || state.kind === "checking" ? (
          <Button
            type="button"
            variant="outline"
            className="sm:mr-2"
            disabled={state.kind === "checking" || using !== null}
            onClick={check}
          >
            Check again
          </Button>
        ) : null}
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </div>
  );
}

function PlanItem({
  plan,
  usageLine,
  using,
  onUse,
}: {
  plan: PlanRow;
  usageLine: string | undefined;
  using: string | null;
  onUse: (planId: string) => void;
}) {
  const pill = PILL[plan.pill];
  return (
    <li className="flex items-center gap-4 px-4 py-3.5" data-plan-row={plan.id}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-semibold text-foreground">{plan.name}</span>
          <span className={cn(CHIP_BASE, pill.tone)} data-plan-pill={plan.pill}>
            {pill.label}
          </span>
        </div>
        <p className="mt-0.5 text-sm text-muted-foreground">{plan.displayName}</p>
        {usageLine ? <p className="mt-1.5 text-xs text-muted-foreground">{usageLine}</p> : null}
      </div>
      {plan.account === "connected" ? (
        <Button type="button" variant="outline" size="sm" disabled>
          In use <Check aria-hidden="true" className="ml-1 h-3.5 w-3.5" />
        </Button>
      ) : (plan.account === "removed" || plan.account === "available") && plan.pill !== "used-up" ? (
        <Button type="button" variant="outline" size="sm" disabled={using !== null} onClick={() => onUse(plan.id)}>
          {using === plan.id ? <Loader2 aria-hidden="true" className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
          Use this plan
        </Button>
      ) : null}
    </li>
  );
}
