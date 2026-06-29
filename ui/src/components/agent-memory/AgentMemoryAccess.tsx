import { useContext, useEffect, useMemo, useState } from "react";
import { Brain, Lock } from "lucide-react";
import { GatewayContext } from "@/gateway/store";
import { useMemorySystemList } from "@/monitors/hooks";
import {
  updateMemorySystemAccess,
  type AccessAgentEntry,
  type AccessJson,
  type MemorySystemRow,
} from "@/monitors/memory-systems";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

/** An agent's effective access: its named row, else the `*` fallback. Used to
 *  preserve r/w when writing a named override. */
function effectiveEntry(access: AccessJson, agentId: string): AccessAgentEntry {
  const star = access.agents["*"] ?? { r: false, w: false, s: false };
  const base = access.agents[agentId] ?? star;
  return { r: !!base.r, w: !!base.w, s: base.s ?? !!base.r };
}

/** Does this agent auto-search the system? Owner, or an explicit named
 *  `s:true` — never via the `*` fallback (mirrors the server resolver
 *  getAgentMemorySystemSourceIds, so one agent's memory doesn't bleed into
 *  every other agent's fan-out). */
function agentSearchesSystem(access: AccessJson, agentId: string): boolean {
  if (access.owners.includes(agentId)) return true;
  return access.agents[agentId]?.s === true;
}

/**
 * Per-agent "search context" panel for the Agent → Advanced → Memory sub-tab.
 * Lists every memory system with a toggle that controls whether this agent
 * auto-searches it (the `s` flag in the system's access.json). Writes through
 * `memory_systems.update_access` — the same RPC the Memories access editor
 * uses — so both surfaces edit one source of truth on disk.
 */
export function AgentMemoryAccess({ agentId }: { agentId: string }) {
  const gw = useContext(GatewayContext);
  const systems = useMemorySystemList();
  // Optimistic overrides keyed by slug. The switch reflects the click
  // instantly; the override is dropped once the monitor's data catches up
  // (so there's no flick-back while update_access + the refresh round-trip).
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});

  const rows = useMemo(
    () => [...systems].sort((a, b) => (a.title ?? a.slug).localeCompare(b.title ?? b.slug)),
    [systems],
  );

  // Reconcile: drop an optimistic override once server data matches it.
  useEffect(() => {
    setOptimistic((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const sys of systems) {
        if (sys.slug in next && agentSearchesSystem(sys.access_json, agentId) === next[sys.slug]) {
          delete next[sys.slug];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [systems, agentId]);

  async function toggle(sys: MemorySystemRow, next: boolean) {
    if (!gw) return;
    const cur = effectiveEntry(sys.access_json, agentId);
    // Always write a NAMED override for this agent — never edit the `*` row
    // (that would change every unnamed agent). Turning ON also grants read:
    // you can't fan-out search a system you can't read.
    const nextEntry: AccessAgentEntry = next
      ? { r: true, w: cur.w, s: true }
      : { r: cur.r, w: cur.w, s: false };
    const nextAccess: AccessJson = {
      ...sys.access_json,
      agents: { ...sys.access_json.agents, [agentId]: nextEntry },
    };
    setOptimistic((o) => ({ ...o, [sys.slug]: next })); // instant UI, no flick-back
    try {
      await updateMemorySystemAccess(gw, sys.slug, nextAccess);
    } catch (err) {
      setOptimistic((o) => {
        const n = { ...o };
        delete n[sys.slug]; // revert to server state on failure
        return n;
      });
      toast.error(`Failed to update memory access: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (rows.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-card/40 px-6 py-10 text-center">
        <p className="text-sm font-medium">No memory systems yet</p>
        <p className="text-xs text-muted-foreground mt-1">
          Create one from the Memories page, then wire it to this agent here.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-lg bg-sidebar-accent flex items-center justify-center shrink-0">
          <Brain className="w-4 h-4 text-brand-icon" strokeWidth={2} />
        </div>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">Search context</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Which memory systems this agent searches automatically (its{" "}
            <code>context_search</code> fan-out). Turning one on also grants read access.
          </p>
        </div>
      </div>

      <div className="rounded-xl border border-border divide-y divide-border/60 overflow-hidden">
        {rows.map((sys) => {
          const isOwner = sys.access_json.owners.includes(agentId);
          const checked = sys.slug in optimistic
            ? optimistic[sys.slug]
            : agentSearchesSystem(sys.access_json, agentId);
          return (
            <div key={sys.slug} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium truncate">{sys.title ?? sys.slug}</span>
                  <AudiencePill audience={sys.audience} />
                  {isOwner && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                      <Lock className="w-3 h-3" /> owner
                    </span>
                  )}
                </div>
                {sys.summary && (
                  <p className="text-xs text-muted-foreground truncate mt-0.5">{sys.summary}</p>
                )}
              </div>
              <Switch
                checked={checked}
                disabled={isOwner}
                onCheckedChange={(v) => void toggle(sys, v)}
                aria-label={`Include ${sys.title ?? sys.slug} in ${agentId} search context`}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AudiencePill({ audience }: { audience: "internal" | "public" }) {
  const isPublic = audience === "public";
  return (
    <span
      className={cn(
        "inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide border",
        isPublic
          ? "bg-emerald-100 text-emerald-700 border-emerald-200"
          : "bg-muted text-muted-foreground border-border",
      )}
    >
      {audience}
    </span>
  );
}
