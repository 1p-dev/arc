import { AlertTriangle, ChevronDown } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import {
  POOL_HARNESS_IDS,
  POOL_NATIVE_HARNESS_ID,
  type AccountPool,
} from "@/gateway/accountPools";
import { poolHarnessLabel } from "@/lib/accountPoolDisplay";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";

const HARNESS_DESCRIPTIONS: Readonly<Record<string, string>> = {
  [POOL_NATIVE_HARNESS_ID]: "Arc's built-in chats, tasks and subagents.",
  claude: "Anthropic's Claude Code CLI harness.",
  codex: "OpenAI's Codex CLI harness.",
  kimi: "Moonshot's Kimi Code CLI harness.",
  opencode: "OpenCode CLI harness.",
  copilot: "GitHub Copilot CLI harness.",
  antigravity: "Antigravity CLI harness (runs on paired computers' sign-ins).",
};

/**
 * Collapsed "Allowed harnesses · All compatible" row on the pool tab (step 2).
 *
 * Reads ONLY `pool.allowedHarnessesPolicy` (never `allowedHarnesses`).
 * - Older runtime without `allowedHarnessesPolicy`: renders nothing.
 * - Single-pool default with `"all-compatible"`: stays hidden to keep Default Pool quiet.
 * - `"invalid"`: renders a visible danger Notice with its reason and a Reset action,
 *   never displaying as "All compatible".
 */
export function PoolAllowedHarnessesRow({
  pool,
  multiPool,
  busy = false,
  sharedProjectsLine,
  onChangeAllowed,
}: {
  pool: AccountPool;
  multiPool: boolean;
  busy?: boolean;
  /** Names the projects sharing the pool, above the switches: they save on a click. */
  sharedProjectsLine?: ReactNode;
  onChangeAllowed: (next: string[] | null) => Promise<void> | void;
}) {
  const [open, setOpen] = useState(false);
  const [seededPoolId, setSeededPoolId] = useState(pool.id);
  const effectiveSetRef = useRef<Set<string>>(new Set());
  if (seededPoolId !== pool.id) {
    setSeededPoolId(pool.id);
    setOpen(false);
  }

  const policy = pool.allowedHarnessesPolicy;
  if (!policy) return null;
  if (!multiPool && policy.mode === "all-compatible") return null;

  const isRestricted = policy.mode === "restricted";
  const isInvalid = policy.mode === "invalid";

  // Include every built-in harness id plus any extra id returned in a restricted policy.
  const harnessIds: string[] = [...POOL_HARNESS_IDS];
  if (isRestricted) {
    for (const id of policy.harnesses) {
      if (!harnessIds.includes(id)) harnessIds.push(id);
    }
  }

  const allowedSet = new Set<string>(
    policy.mode === "all-compatible" ? harnessIds : policy.mode === "restricted" ? policy.harnesses : [],
  );
  effectiveSetRef.current = allowedSet;

  const summary = isInvalid
    ? "Needs repair"
    : isRestricted
      ? policy.harnesses.map((id) => poolHarnessLabel(id)).join(", ")
      : "All compatible";

  const toggleHarness = (harnessId: string, enabled: boolean) => {
    if (busy) return;
    const nextSet = new Set(effectiveSetRef.current);
    if (enabled) {
      nextSet.add(harnessId);
    } else {
      nextSet.delete(harnessId);
    }
    // Runtime refuses an empty allowedHarnesses array (pass null for all compatible).
    if (nextSet.size === 0) return;
    effectiveSetRef.current = nextSet;
    const allEnabled = harnessIds.every((id) => nextSet.has(id));
    void onChangeAllowed(allEnabled ? null : harnessIds.filter((id) => nextSet.has(id)));
  };

  const resetToAll = () => {
    if (busy) return;
    effectiveSetRef.current = new Set(harnessIds);
    void onChangeAllowed(null);
  };

  const singleRemaining = isRestricted && allowedSet.size <= 1;

  return (
    <section
      aria-labelledby="pool-allowed-harnesses-heading"
      className="space-y-2.5 border-t border-border pt-4"
      data-pool-allowed-harnesses={pool.id}
      data-allowed-harnesses-mode={policy.mode}
    >
      {isInvalid ? (
        <Notice tone="danger" accent role="alert" data-allowed-harnesses-invalid>
          <AlertTriangle aria-hidden="true" />
          <NoticeTitle>Allowed harnesses could not be read</NoticeTitle>
          <NoticeText className="space-y-2">
            <p className="text-xs">{policy.reason}</p>
            <div className="pt-0.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={resetToAll}
                data-allowed-harnesses-repair-reset
                className="h-8 rounded-full px-3 text-xs [corner-shape:round] [@media(pointer:coarse)]:min-h-11"
              >
                Reset to all compatible
              </Button>
            </div>
          </NoticeText>
        </Notice>
      ) : null}

      <Collapsible open={open} onOpenChange={setOpen}>
        <h3 id="pool-allowed-harnesses-heading" className="m-0">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              aria-expanded={open}
              data-allowed-harnesses-trigger
              className="flex w-full items-center justify-between gap-3 rounded-lg py-1 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
            >
              <span className="shrink-0 text-sm font-semibold text-foreground">Allowed harnesses</span>
              <span className="flex min-w-0 items-center gap-2">
                {isInvalid ? (
                  <span
                    data-allowed-harnesses-invalid-badge
                    className={cn(
                      "inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-xs font-medium",
                      availabilityToneClasses("automatic"),
                    )}
                  >
                    Invalid
                  </span>
                ) : isRestricted ? (
                  <Badge variant="secondary">Restricted</Badge>
                ) : null}
                <span className="truncate text-xs text-muted-foreground" data-allowed-harnesses-summary>
                  {summary}
                </span>
                <ChevronDown
                  className={cn(
                    "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
                    open && "rotate-180",
                  )}
                  aria-hidden="true"
                />
              </span>
            </button>
          </CollapsibleTrigger>
        </h3>

        <CollapsibleContent className="pt-2">
          <div className="space-y-2">
            {sharedProjectsLine}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                By default any compatible harness may use accounts and sign-ins in {pool.name}. Switch off a harness to
                block it here.
              </p>
              {isRestricted || isInvalid ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={resetToAll}
                  data-allowed-harnesses-reset
                  className="h-8 rounded-full px-2.5 text-xs text-muted-foreground [corner-shape:round] hover:text-foreground [@media(pointer:coarse)]:min-h-11"
                >
                  Reset to all compatible
                </Button>
              ) : null}
            </div>

            {singleRemaining ? (
              <p className="text-xs text-muted-foreground" data-allowed-harnesses-min-note>
                At least one harness must stay allowed. Reset to all compatible to remove the restriction.
              </p>
            ) : null}

            <div className="divide-y divide-border/60">
              {harnessIds.map((harnessId) => {
                const label = poolHarnessLabel(harnessId);
                const checked = allowedSet.has(harnessId);
                const isLastChecked = checked && allowedSet.size <= 1;
                const description = HARNESS_DESCRIPTIONS[harnessId] ?? `Coding harness (${harnessId}).`;
                return (
                  <div
                    key={harnessId}
                    className="flex items-center justify-between gap-3 py-2.5"
                    data-allowed-harness-row={harnessId}
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground">
                        {label}
                        {harnessId === POOL_NATIVE_HARNESS_ID ? (
                          <>
                            {" "}
                            <span className="ml-1 text-xs font-normal text-muted-foreground">built-in</span>
                          </>
                        ) : null}
                      </p>
                      <p className="text-xs text-muted-foreground">{description}</p>
                    </div>
                    <Switch
                      checked={checked}
                      disabled={busy || isLastChecked}
                      onCheckedChange={(next) => toggleHarness(harnessId, next)}
                      aria-label={`Allow ${label} in ${pool.name}`}
                      data-allowed-harness-switch={harnessId}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
