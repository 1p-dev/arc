import { useCallback, useContext, useEffect, useState, type FormEvent } from "react";
import { Loader2, Plus, RotateCcw, Shield, TriangleAlert, X } from "lucide-react";
import { toast } from "sonner";
import { SECTION_LIST_CLASS, SectionCount, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { GatewayContext } from "@/gateway/store";
import { cn } from "@/lib/utils";

const MUTED_WHEN_DISABLED = "disabled:opacity-100 disabled:text-muted-foreground";

/**
 * Matches the runtime canon (`canon/outside-relay-targets.ts`):
 * canonical, well-formed `agent:<id>:subagent:<id>` key with no wildcards or whitespace.
 */
export function isCanonicalSubagentSessionKey(value: string): boolean {
  const folded = value.trim().toLowerCase();
  if (!folded || /\s/u.test(folded) || folded.includes("*")) {
    return false;
  }
  const parts = folded.split(":");
  if (parts.length < 4 || parts[0] !== "agent" || parts[2] !== "subagent") {
    return false;
  }
  return parts.every((segment) => segment.trim().length > 0);
}

type RelayTargetsPayload = {
  agentId: string;
  targets: string[] | null;
  defaults: string[];
};

type Props = {
  agentId: string;
  agentName: string;
};

/**
 * Operator-only editor for one agent's `outsideRelayTargets` (T-1210):
 * canonical `agent:<id>:subagent:<id>` session keys that outside turns
 * (webhooks, cron jobs, email, and contacts) on this agent may message across
 * the outside team-chat fence. Backed by ADMIN-scoped
 * `agent.outsideRelayTargets.{get,set}`.
 */
export function OutsideRelayTargetsSection({ agentId, agentName }: Props) {
  const gw = useContext(GatewayContext);
  const [state, setState] = useState<RelayTargetsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!gw) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setUnavailable(false);
    try {
      const res = await gw.request("agent.outsideRelayTargets.get", { agentId });
      if (!res.ok) {
        if (res.error?.code === "UNKNOWN") {
          // Isolated unit-test gateway stub without this RPC registered.
          setUnavailable(true);
          return;
        }
        const message =
          (res.payload as { message?: string } | undefined)?.message ??
          res.error?.message ??
          "Could not load outside relay targets.";
        setError(message);
        return;
      }
      const payload = res.payload as RelayTargetsPayload | undefined;
      if (payload) {
        setState({
          agentId: payload.agentId ?? agentId,
          targets: Array.isArray(payload.targets) ? payload.targets : null,
          defaults: Array.isArray(payload.defaults) ? payload.defaults : [],
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [agentId, gw]);

  useEffect(() => {
    void load();
  }, [load]);

  const persist = async (nextTargets: string[] | null, successMessage: string): Promise<boolean> => {
    if (!gw || saving) return false;
    setSaving(true);
    try {
      const res = await gw.request("agent.outsideRelayTargets.set", {
        agentId,
        targets: nextTargets,
      });
      if (!res.ok) {
        const message =
          (res.payload as { message?: string } | undefined)?.message ??
          res.error?.message ??
          "Could not save outside relay targets.";
        toast.error(message);
        return false;
      }
      const payload = res.payload as RelayTargetsPayload | undefined;
      setState({
        agentId: payload?.agentId ?? agentId,
        targets: Array.isArray(payload?.targets) ? payload.targets : null,
        defaults: Array.isArray(payload?.defaults) ? payload.defaults : (state?.defaults ?? []),
      });
      toast.success(successMessage);
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  if (unavailable || !gw) {
    return null;
  }

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    const candidate = draft.trim().toLowerCase();
    if (!candidate) return;
    if (!isCanonicalSubagentSessionKey(candidate)) {
      setValidationError(
        "Use a canonical agent:<id>:subagent:<id> session key (no wildcards, spaces, or operator chats).",
      );
      return;
    }
    setValidationError(null);
    const base = state?.targets ?? [];
    if (base.includes(candidate)) {
      setDraft("");
      return;
    }
    const next = [...base, candidate].toSorted();
    const ok = await persist(next, "Outside relay targets saved");
    if (ok) {
      setDraft("");
    }
  };

  const handleRemove = (target: string) => {
    if (!state?.targets) return;
    const next = state.targets.filter((item) => item !== target);
    // When no site defaults are set, removing the last entry clears the override cleanly.
    const nextValue = next.length === 0 && state.defaults.length === 0 ? null : next;
    void persist(nextValue, "Outside relay target removed");
  };

  const handleClearOverride = () => {
    void persist(null, "Cleared per-agent outside relay override");
  };

  const handleBlockDefaults = () => {
    void persist([], "Blocked site default outside relay targets for this agent");
  };

  const ownTargets = state?.targets ?? null;
  const defaults = state?.defaults ?? [];
  const count = ownTargets !== null ? ownTargets.length : defaults.length;
  const note =
    loading && !state ? undefined : ownTargets === null ? (
      defaults.length > 0 ? (
        <span className="text-xs text-muted-foreground">
          Uses site default ({defaults.length})
        </span>
      ) : (
        <SectionCount value={0} label="targets" />
      )
    ) : (
      <SectionCount value={count} label={count === 1 ? "target" : "targets"} />
    );

  return (
    <section
      className="space-y-3"
      aria-labelledby="permissions-outside-relay-heading"
      data-testid="agent-outside-relay-targets"
    >
      <SubsectionHeader
        headingId="permissions-outside-relay-heading"
        title="Outside relay targets"
        note={note}
        description={`Sessions that outside turns (webhooks, cron jobs, email, and contacts) on ${agentName} may message across the outside fence. Only canonical agent:<id>:subagent:<id> keys are accepted.`}
        action={
          ownTargets !== null ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={handleClearOverride}
              className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
              {defaults.length > 0 ? "Use site default" : "Clear all"}
            </Button>
          ) : defaults.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={handleBlockDefaults}
              className="h-8 text-xs"
            >
              Block site defaults
            </Button>
          ) : undefined
        }
      />

      {error ? (
        <Notice tone="danger" accent>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>{error}</NoticeText>
          <NoticeEnd>
            <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => void load()}>
              Retry
            </Button>
          </NoticeEnd>
        </Notice>
      ) : loading && !state ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
          <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          Loading outside relay targets...
        </div>
      ) : (
        <>
          {ownTargets === null ? (
            defaults.length > 0 ? (
              <div className="space-y-1.5">
                <p className="text-xs text-muted-foreground">
                  Inheriting site defaults (adding a target below sets {agentName}&apos;s own list instead):
                </p>
                <ul aria-label="Inherited site default outside relay targets" className={SECTION_LIST_CLASS}>
                  {defaults.map((target) => (
                    <li key={target} className="flex min-h-9 items-center gap-2 px-4 py-1.5">
                      <Shield aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{target}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                None set. Outside turns on {agentName} can only message their own session tree or reply to an inside
                session that opened the thread.
              </p>
            )
          ) : ownTargets.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Empty list for {agentName}
              {defaults.length > 0 ? " (overrides and blocks the site default targets)" : ""}.
            </p>
          ) : (
            <ul aria-label="Outside relay targets" className={SECTION_LIST_CLASS}>
              {ownTargets.map((target) => (
                <li key={target} className="flex min-h-10 items-center gap-2 px-4 py-1.5">
                  <Shield aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{target}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${target}`}
                    disabled={saving}
                    onClick={() => handleRemove(target)}
                    className={cn("h-8 w-8 text-muted-foreground hover:text-destructive", MUTED_WHEN_DISABLED)}
                  >
                    <X aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <form onSubmit={(event) => void handleAdd(event)} className="flex flex-wrap items-start gap-2 pt-1">
            <div className="min-w-[16rem] flex-1 space-y-1">
              <Input
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (validationError) setValidationError(null);
                }}
                placeholder="agent:local-lead:subagent:a2a-..."
                aria-label="Outside relay target session key"
                disabled={saving}
                className="h-8 font-mono text-xs"
              />
              {validationError ? (
                <p role="alert" className="text-xs text-destructive">
                  {validationError}
                </p>
              ) : null}
            </div>
            <Button type="submit" variant="outline" size="sm" disabled={saving || !draft.trim()} className="h-8 gap-1 text-xs">
              {saving ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Plus aria-hidden="true" className="h-3.5 w-3.5" />}
              Add target
            </Button>
          </form>
        </>
      )}
    </section>
  );
}
