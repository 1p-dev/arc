import { useContext, useMemo, useState } from "react";
import { Brain, Loader2, Lock } from "lucide-react";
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

/** An agent's effective access: its named row, else the `*` fallback. `s`
 *  (search-default) defaults to `r` when absent, matching the server. */
function effectiveEntry(access: AccessJson, agentId: string): AccessAgentEntry {
  const star = access.agents["*"] ?? { r: false, w: false, s: false };
  const base = access.agents[agentId] ?? star;
  return { r: !!base.r, w: !!base.w, s: base.s ?? !!base.r };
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
  const [savingSlug, setSavingSlug] = useState<string | null>(null);

  const rows = useMemo(
    () => [...systems].sort((a, b) => (a.title ?? a.slug).localeCompare(b.title ?? b.slug)),
    [systems],
  );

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
    setSavingSlug(sys.slug);
    try {
      await updateMemorySystemAccess(gw, sys.slug, nextAccess);
      // The memory-systems monitor refreshes from the `memory_systems.updated`
      // event the RPC emits, so the toggle reflects the new on-disk state.
    } catch (err) {
      toast.error(`Failed to update memory access: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingSlug(null);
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
          const eff = effectiveEntry(sys.access_json, agentId);
          const isOwner = sys.access_json.owners.includes(agentId);
          const saving = savingSlug === sys.slug;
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
              {saving ? (
                <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
              ) : (
                <Switch
                  checked={isOwner ? true : eff.s}
                  disabled={isOwner}
                  onCheckedChange={(v) => void toggle(sys, v)}
                  aria-label={`Include ${sys.title ?? sys.slug} in ${agentId} search context`}
                />
              )}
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
