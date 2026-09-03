import { useCallback, useEffect, useMemo } from "react";
import type { AgentEntry } from "@/monitors/agents";
import { rankAgentsByUsage, type AgentUsageMap } from "@/hooks/useAgentUsage";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";

/**
 * PARKED 2026-09-03 -- not mounted anywhere. See README.md in this directory.
 *
 * The quick-switch row of the three best-used agents that sat above the
 * new-chat hero. Clicking a card re-pointed the composer at that agent, its
 * avatar flew up into the composer and the next-best agent bounced into the
 * gap. Lifted out of pages/Index.tsx; `useRecentAgents` gathers the ranking
 * that lived inline there, and the two name helpers are local copies of
 * Index.tsx's so this file stands on its own.
 */

function agentDisplayName(agent: AgentEntry): string {
  return agent.name || agent.id;
}

function agentSubtitle(agent: AgentEntry): string {
  if (agent.isDefault) return "Default";
  if (agent.profile?.domain) return agent.profile.domain;
  if (agent.heartbeat?.model) return agent.heartbeat.model;
  return agent.id;
}

/**
 * The best agents by usage (main pinned first), minus the current agent -- so
 * the one you are on is the one that "jumped" into the composer and the
 * next-best pops into the row. Before any usage builds up, the standard trio
 * leads. Index.tsx gated the landing's first paint on `useAgentUsage().ready`
 * for this ranking; re-add that gate with the row.
 */
export function useRecentAgents(
  agents: AgentEntry[],
  usage: AgentUsageMap,
  selectedId: string | undefined,
): AgentEntry[] {
  return useMemo(
    () =>
      rankAgentsByUsage(agents, usage, ["main", "general", "passthrough"])
        .filter((a) => a.id !== selectedId)
        .slice(0, RECENT_VISIBLE),
    [agents, usage, selectedId],
  );
}

/** One-line description for an agent card -- prefers the profile blurb. */
function agentCardDescription(agent: AgentEntry): string {
  return (
    agent.profile?.strengths ||
    agent.profile?.description ||
    agent.profile?.domain ||
    agentSubtitle(agent)
  );
}

// ---------------------------------------------------------------------------
// Last-used agents row (above the home tabs)
// ---------------------------------------------------------------------------

const RECENT_VISIBLE = 3; // best-N agents shown in the quick-switch row

// Survives the ChatArtifactWorkspace remount that an agent switch triggers
// (the runtime key changes), so we can bounce in ONLY the card that just
// (re)entered the row and leave the rest sitting still.
let prevVisibleAgentIds: string[] = [];

/**
 * Animate a small avatar clone from a recent-agent card up to the composer's
 * agent avatar, so picking an agent reads as "this one jumped into the chat".
 * Pure DOM + Web Animations API -- there's no animation library in the project.
 * The clone lives inside a fixed, viewport-clipped layer so it can never extend
 * the document and trigger a scrollbar / page jump on mobile.
 */
export function flyAvatarToComposer(sourceEl: HTMLElement | null, avatarSrc: string) {
  if (!sourceEl) return;
  const target = document.querySelector<HTMLElement>("[data-agent-avatar-target]");
  if (!target) return;
  const from = sourceEl.getBoundingClientRect();
  const to = target.getBoundingClientRect();
  if (from.width === 0 || to.width === 0) return;

  const layer = document.createElement("div");
  Object.assign(layer.style, {
    position: "fixed",
    inset: "0",
    overflow: "hidden",
    pointerEvents: "none",
    zIndex: "9999",
  } satisfies Partial<CSSStyleDeclaration>);

  const clone = document.createElement("img");
  clone.src = avatarSrc;
  Object.assign(clone.style, {
    position: "absolute",
    left: `${from.left}px`,
    top: `${from.top}px`,
    width: `${from.width}px`,
    height: `${from.height}px`,
    borderRadius: "9999px",
    objectFit: "cover",
    boxShadow: "0 6px 20px -6px rgba(0,0,0,0.35)",
  } satisfies Partial<CSSStyleDeclaration>);
  layer.appendChild(clone);
  document.body.appendChild(layer);

  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  const endScale = to.width / from.width;

  const anim = clone.animate(
    [
      { transform: "translate(0,0) scale(1)", opacity: 1 },
      { transform: `translate(${dx * 0.5}px, ${dy * 0.5 - 28}px) scale(${(1 + endScale) / 2})`, opacity: 1, offset: 0.55 },
      { transform: `translate(${dx}px, ${dy}px) scale(${endScale})`, opacity: 0.15 },
    ],
    { duration: 540, easing: "cubic-bezier(0.34, 1.3, 0.64, 1)" },
  );
  const cleanup = () => layer.remove();
  anim.onfinish = cleanup;
  anim.oncancel = cleanup;
}

/**
 * A short horizontal strip of the best recently-used agents, shown above the
 * ChatHomeTabs on the new-chat empty state. Each card (avatar + name +
 * description) re-points the composer at that agent when clicked, with the
 * picked avatar flying up to the composer and its replacement bouncing in.
 * The container reserves its height so the row never pushes the rest of the
 * empty state around as cards swap. Only the freshly-(re)entered card animates
 * in; the cards that were already shown stay put.
 */
export function LastUsedAgentsRow({
  recent,
  onPick,
}: {
  recent: AgentEntry[];
  onPick: (agent: AgentEntry, sourceEl: HTMLElement | null) => void;
}) {
  // After each render, remember what's currently shown so the NEXT mount (an
  // agent switch remounts this subtree) can tell which card is freshly entered.
  useEffect(() => {
    prevVisibleAgentIds = recent.map((a) => a.id);
  });

  // Zoom + bounce a card in on mount, but only if it wasn't already on screen
  // before this render pass. Driven by the Web Animations API rather than a
  // Tailwind keyframe so it's reliable without a dev-server restart, and so it
  // works across the ChatArtifactWorkspace remount that a switch forces. Stable
  // ref => fires once per card mount (surviving cards don't re-animate).
  const bounceIn = useCallback((el: HTMLButtonElement | null) => {
    if (!el) return;
    const id = el.dataset.agentId || "";
    if (prevVisibleAgentIds.includes(id)) return; // already shown -> stay still
    el.animate(
      [
        { opacity: 0, transform: "scale(0.3)" },
        { opacity: 1, transform: "scale(1.12)", offset: 0.55 },
        { transform: "scale(0.96)", offset: 0.78 },
        { opacity: 1, transform: "scale(1)" },
      ],
      { duration: 420, easing: "ease-out" },
    );
  }, []);

  return (
    <div className="w-full max-w-[795px] mx-auto px-3 min-h-[56px] flex items-center">
      <div className="flex gap-2 w-full">
        {recent.map((agent) => {
          const aName = agentDisplayName(agent);
          return (
            <button
              key={agent.id}
              ref={bounceIn}
              data-agent-id={agent.id}
              type="button"
              onClick={(e) => onPick(agent, e.currentTarget.querySelector("img"))}
              title={`Chat with ${aName}`}
              className="flex items-center gap-2.5 flex-1 min-w-0 rounded-xl border border-border bg-card px-3 py-2 text-left transition-colors hover:border-brand-icon/40"
            >
              <img
                src={getAgentAvatarUrl(agent)}
                onError={handleAvatarError(agent)}
                alt={aName}
                className="w-9 h-9 rounded-full object-cover shrink-0"
              />
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-foreground truncate">{aName}</div>
                <div className="text-[11px] text-muted-foreground truncate">{agentCardDescription(agent)}</div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
