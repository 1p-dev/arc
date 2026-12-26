/**
 * Forge pane -- right-panel surface for the gallery-first agent catalogue.
 *
 * Browse/select only. Two modes:
 *
 *   gallery   -- horizontal sliding rows of template tiles, grouped by
 *                category. Top row is "Popular". Clicking a tile flips to
 *                preview.
 *   preview   -- one template rendered as an orbiting constellation
 *                (ForgeOrbitPreview): a central identity node with the detail
 *                sections orbiting as selectable satellites.
 *
 * The pane never edits or commits -- agent creation is a chat action
 * (`agent_forge`). Forge awareness reaches the agent as a hidden site-context
 * marker built from forgeContextBus in ChatArtifactWorkspace's
 * transformUserMessage. See private-repo/1p/plans/forge-visualiser-unification/PLAN.md.
 */

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { QuietScroller } from "@/components/QuietScroller";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Search,
  Shield,
  Shuffle,
  Sparkles,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { GatewayContext } from "@/gateway/store";
import { panelCommandBus, type PanelCommand } from "@/components/flowdown/panelCommandBus";
import { forgeContextBus } from "./forgeContextBus";
import { useSurfacePresence } from "@/hooks/useSurfacePresence";
import ForgeOrbitPreview from "./ForgeOrbitPreview";
import { fuzzyRank } from "./forgeFuzzy";
import type { TemplateSummary, TemplateFull } from "./forgePreviewShared";
import {
  useRightPanel,
  type ForgeFilter,
} from "./RightPanelContext";

/** Which templates appear in the "Popular" row. Curated by hand for now.
 *  Picks cover the highest-demand hire targets: a generic senior dev,
 *  a frontend dev, an AI engineer (hot), content + copy + SEO for
 *  marketing, and customer support for ops. Ordered by likely default-pick. */
const POPULAR_TEMPLATE_IDS = [
  "frontend-developer",
  "content-manager",
  "copywriter",
  "seo-specialist",
  "senior-developer",
  "customer-support",
  "social-media-manager",
];

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface ForgePaneProps {
  onClose: () => void;
}

// ---------------------------------------------------------------------------
// Main pane
// ---------------------------------------------------------------------------

export default function ForgePane({ onClose }: ForgePaneProps) {
  const {
    forgeMode,
    forgeFilter,
    forgeSelectedTemplateId,
    forgeSelectedTemplate,
    setForgeMode,
    setForgeFilter,
    setForgeSelectedTemplateId,
    setForgeSelectedTemplate,
  } = useRightPanel();
  const gw = useContext(GatewayContext);

  const [templates, setTemplates] = useState<TemplateSummary[] | null>(null);
  const [templatesLoading, setTemplatesLoading] = useState(false);

  // Attach forge as a presence surface while the catalogue is mounted, so the
  // agent's standing [Active surfaces: ...] line reflects it. Key derived from
  // the chat URL (the pane doesn't carry the sessionKey).
  const forgeSessionKey = useMemo(() => {
    try {
      const url = new URL(window.location.href);
      return (url.pathname.match(/\/chat\/(.+)/)?.[1] ?? "").replaceAll("/", ":");
    } catch { return ""; }
  }, []);
  useSurfacePresence(forgeSessionKey || undefined, "forge");

  // Publish Forge state to the module-level bus on EVERY render. The
  // `transformUserMessage` in ChatArtifactWorkspace reads the bus
  // synchronously when composing the extraSystemPrompt rider. Publishing
  // during render guarantees the bus is always up to date no matter
  // when React re-renders, and survives HMR module replacement without
  // going stale. Same pattern Flowdown uses, just fired every render.
  const currentSelectedTemplate = useMemo(() => {
    const selectedFromContext =
      forgeSelectedTemplate && (!forgeSelectedTemplateId || forgeSelectedTemplate.id === forgeSelectedTemplateId)
        ? forgeSelectedTemplate
        : null;
    const selectedSummary = forgeSelectedTemplateId
      ? templates?.find((t) => t.id === forgeSelectedTemplateId)
      : null;
    const base =
      selectedFromContext ??
      (selectedSummary ? {
        id: selectedSummary.id,
        name: selectedSummary.name,
        title: selectedSummary.title,
        description: selectedSummary.description,
        domain: selectedSummary.domain,
        sandbox: selectedSummary.sandbox,
      } : null) ??
      forgeContextBus.read().selectedTemplate ??
      null;
    return base;
  }, [forgeSelectedTemplate, forgeSelectedTemplateId, templates]);
  {
    forgeContextBus.publish({
      mode: forgeMode,
      filter: forgeFilter,
      selectedTemplate: currentSelectedTemplate,
    });
  }

  // NOTE: forge awareness now travels as a hidden site-context marker built
  // from forgeContextBus in ChatArtifactWorkspace's transformUserMessage (there
  // is no server-side forge.session.state RPC). Deliberately no unmount-clear on
  // the bus: ForgePane remounts when the session resolves, and clearing during
  // that brief unmount would race the next send; the marker is gated on
  // state.tool === "forge" so stale bus data can't leak into non-forge sessions.

  // Template cache for preview/building so we only fetch each full template
  // once per session.
  const templateCacheRef = useRef<Map<string, TemplateFull>>(new Map());

  /** Load the summary list on first mount. */
  useEffect(() => {
    if (!gw || templates) return;
    setTemplatesLoading(true);
    gw.request("agent.templates.list", {})
      .then((res) => {
        if (res.ok && res.payload) {
          const payload = res.payload as { templates?: TemplateSummary[] };
          setTemplates(payload.templates ?? []);
        }
      })
      .catch(() => setTemplates([]))
      .finally(() => setTemplatesLoading(false));
  }, [gw, templates]);

  /** Fetch one template in full and cache it. */
  const fetchTemplate = useCallback(
    async (templateId: string): Promise<TemplateFull | null> => {
      const cached = templateCacheRef.current.get(templateId);
      if (cached) return cached;
      if (!gw) return null;
      try {
        const res = await gw.request("agent.templates.get", { id: templateId });
        if (res.ok && res.payload) {
          const full = res.payload as TemplateFull;
          templateCacheRef.current.set(templateId, full);
          return full;
        }
      } catch {
        // fall through
      }
      return null;
    },
    [gw],
  );

  /** Stable callback for ForgePreview to publish the full template
   *  summary on load. Inlining this at the callsite would recreate the
   *  function every render, refire ForgePreview's effect, trigger
   *  setForgeSelectedTemplate, re-render this component, and infinite-
   *  loop -- which freezes the whole page as soon as you try to type. */
  const publishSelectedTemplateSummary = useCallback((t: TemplateFull) => {
    const summary = {
      id: t.id,
      name: t.name,
      title: t.title,
      description: t.description,
      domain: t.domain,
      sandbox: t.sandbox,
    };
    setForgeSelectedTemplate(summary);
    // Also push directly to the bus so the rider sees it immediately
    // on the next user turn, even if React hasn't re-rendered yet.
    forgeContextBus.publish({ selectedTemplate: summary });
  }, [setForgeSelectedTemplate]);

  /** Go from gallery to preview for a given template. Also publishes
   *  the template's name/title/description to the context so the chat
   *  rider can tell main exactly which character is being previewed. */
  const selectTemplate = useCallback(
    async (templateId: string) => {
      setForgeSelectedTemplateId(templateId);
      setForgeMode("preview");
      // Publish summary from the already-loaded gallery list so the
      // rider has a value immediately (no roundtrip).
      const summary = templates?.find((t) => t.id === templateId);
      if (summary) {
        setForgeSelectedTemplate({
          id: summary.id,
          name: summary.name,
          title: summary.title,
          description: summary.description,
          domain: summary.domain,
          sandbox: summary.sandbox,
        });
      }
      // Warm the cache + fallback: if the summary wasn't in the list
      // (restored session, cold load), fetch and publish from the full
      // template instead so the rider still gets rich info.
      const full = await fetchTemplate(templateId);
      if (full && !summary) {
        setForgeSelectedTemplate({
          id: full.id,
          name: full.name,
          title: full.title,
          description: full.description,
          domain: full.domain,
          sandbox: full.sandbox,
        });
      }
    },
    [setForgeMode, setForgeSelectedTemplateId, setForgeSelectedTemplate, fetchTemplate, templates],
  );

  /** Back to gallery from preview. */
  const backToGallery = useCallback(() => {
    setForgeMode("gallery");
    setForgeSelectedTemplateId(null);
  }, [setForgeMode, setForgeSelectedTemplateId]);

  // -------------------------------------------------------------------------
  // Subscribe to LLM-originated forge commands from the panel bus
  // -------------------------------------------------------------------------

  useEffect(() => {
    const unsub = panelCommandBus.subscribe((cmd: PanelCommand) => {
      if (cmd.kind !== "forge") return;
      switch (cmd.type) {
        case "gallery_filter":
          setForgeFilter({
            query: cmd.query,
            domains: cmd.domains,
            templateIds: cmd.templateIds,
          });
          break;
        case "gallery_clear_filter":
          setForgeFilter(null);
          break;
        case "select_template":
          void selectTemplate(cmd.templateId);
          break;
        case "back_to_gallery":
          backToGallery();
          break;
        // Draft-editing verbs (set_field / add_skill / remove_skill / suggest /
        // highlight / commit_request / start_building) are intentionally ignored:
        // the Forge pane is browse/select-only. Creation is a chat action
        // (`agent_forge`), not a card commit.
      }
    });
    return unsub;
  }, [
    setForgeFilter,
    selectTemplate,
    backToGallery,
  ]);

  // -------------------------------------------------------------------------
  // Search input <-> shared ForgeFilter.query. Unifies the operator's search
  // bar with the agent's `gallery_filter` command: both write filter.query, so
  // an agent-set query shows up in the bar and the operator's typing flows
  // through the same pipeline. The input value is local + immediate; the write
  // to the shared filter is debounced. A ref latch tells our own debounced echo
  // apart from an external (agent / clear) change so typing is never clobbered.
  // -------------------------------------------------------------------------

  const [queryInput, setQueryInput] = useState(forgeFilter?.query ?? "");
  const lastQueryRef = useRef(forgeFilter?.query ?? "");

  useEffect(() => {
    const q = forgeFilter?.query ?? "";
    if (q !== lastQueryRef.current) {
      lastQueryRef.current = q;
      setQueryInput(q);
    }
  }, [forgeFilter?.query]);

  useEffect(() => {
    if (queryInput === lastQueryRef.current) return;
    const id = setTimeout(() => {
      lastQueryRef.current = queryInput;
      const base = forgeFilter ?? {};
      const next: ForgeFilter = { ...base, query: queryInput.trim() ? queryInput : undefined };
      const empty = !next.query && !next.domains?.length && !next.templateIds?.length;
      setForgeFilter(empty ? null : next);
    }, 180);
    return () => clearTimeout(id);
  }, [queryInput, forgeFilter, setForgeFilter]);

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Header -- search bar in gallery, back + title in preview. */}
      <div className="flex items-center gap-2 border-b border-border bg-card px-3 py-2.5">
        {forgeMode !== "gallery" && (
          <button
            onClick={backToGallery}
            className="shrink-0 p-1 rounded-xl text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
            title="Back to gallery"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
        )}

        {forgeMode === "gallery" ? (
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="Search agents by name, role, skills…"
              aria-label="Search agents"
              className="w-full rounded-lg border border-border bg-background py-1.5 pl-8 pr-8 text-sm outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary"
            />
            {queryInput && (
              <button
                type="button"
                onClick={() => setQueryInput("")}
                aria-label="Clear search"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        ) : (
          <span className="relative inline-flex flex-1 items-baseline text-base font-semibold">
            Preview
            <svg
              aria-hidden
              viewBox="0 0 64 6"
              preserveAspectRatio="none"
              className="absolute left-0 right-0 -bottom-0.5 h-1 w-full opacity-40"
            >
              <path
                d="M1,3 C10,1 20,5 30,3 S50,1 63,3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.2"
                strokeLinecap="round"
              />
            </svg>
          </span>
        )}

        <button
          onClick={onClose}
          className="shrink-0 p-1 rounded-xl text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          title="Close Forge"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Mode body */}
      {forgeMode === "gallery" && (
        <ForgeGallery
          templates={templates}
          templatesLoading={templatesLoading}
          filter={forgeFilter}
          onClearFilter={() => setForgeFilter(null)}
          onSelectTemplate={selectTemplate}
        />
      )}

      {forgeMode === "preview" && forgeSelectedTemplateId && (
        <ForgePreview
          templateId={forgeSelectedTemplateId}
          fetchTemplate={fetchTemplate}
          onBack={backToGallery}
          onPublishSummary={publishSelectedTemplateSummary}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Gallery view
// ---------------------------------------------------------------------------

interface ForgeGalleryProps {
  templates: TemplateSummary[] | null;
  templatesLoading: boolean;
  filter: ForgeFilter | null;
  onClearFilter: () => void;
  onSelectTemplate: (id: string) => void;
}

function ForgeGallery({
  templates,
  templatesLoading,
  filter,
  onClearFilter,
  onSelectTemplate,
}: ForgeGalleryProps) {
  const query = filter?.query?.trim() ?? "";
  const hasStructural = !!(filter?.templateIds?.length || filter?.domains?.length);

  // Structural narrowing from the agent (templateIds / domains). The query is
  // handled by the fuzzy ranker below, so it's stripped here.
  const structural = useMemo(() => {
    if (!templates) return [];
    return hasStructural && filter ? applyFilter(templates, { ...filter, query: undefined }) : templates;
  }, [templates, filter, hasStructural]);

  // Ranked results whenever a query is present -- whether the operator typed it
  // or the agent set filter.query. filter.query is debounced upstream (header),
  // so this re-ranks at most every ~180ms while typing.
  const ranked = useMemo(() => (query ? fuzzyRank(structural, query) : null), [structural, query]);

  // Category rows for the default view (no query, no structural filter).
  const rows = useMemo(() => {
    if (!templates) return [];
    return buildGalleryRows(templates, null);
  }, [templates]);

  if (templatesLoading && !templates) {
    return <ForgeGallerySkeleton />;
  }

  return (
    <QuietScroller frameClassName="flex-1" className="overflow-y-auto">
      {/* Agent-applied structural narrowing surfaced in the bar, clearable. */}
      {hasStructural && (
        <div className="px-5 py-2 border-b border-border bg-primary/5 flex items-center gap-2 text-xs">
          <Sparkles className="w-3 h-3 text-primary shrink-0" />
          <span className="flex-1 truncate">
            {filter?.templateIds?.length ? `${filter.templateIds.length} suggested` : "Filtered"}
            {filter?.domains?.length ? ` in ${filter.domains.join(", ")}` : ""}
            {query ? ` · matching "${query}"` : ""}
          </span>
          <button onClick={onClearFilter} className="text-primary hover:underline shrink-0">
            Show all
          </button>
        </div>
      )}

      {query ? (
        ranked && ranked.length > 0 ? (
          <div className="flex flex-wrap gap-4 px-5 py-5">
            {ranked.map((t) => (
              <GalleryTile key={t.id} template={t} onSelect={() => onSelectTemplate(t.id)} />
            ))}
          </div>
        ) : (
          <div className="p-8 text-center text-sm text-muted-foreground">
            No agents match “{query}”.
          </div>
        )
      ) : hasStructural ? (
        structural.length > 0 ? (
          <div className="flex flex-wrap gap-4 px-5 py-5">
            {structural.map((t) => (
              <GalleryTile key={t.id} template={t} onSelect={() => onSelectTemplate(t.id)} />
            ))}
          </div>
        ) : (
          <div className="p-8 text-center text-sm text-muted-foreground">
            No agents match.{" "}
            <button onClick={onClearFilter} className="text-primary hover:underline">
              Show all
            </button>
          </div>
        )
      ) : (
        rows.map((row) => (
          <GalleryRow
            key={row.category}
            category={row.category}
            tiles={row.tiles}
            onSelectTemplate={onSelectTemplate}
          />
        ))
      )}
    </QuietScroller>
  );
}

interface GalleryRowData {
  category: string;
  tiles: TemplateSummary[];
}

/** Order of categories in the gallery. "Popular" always first.
 *  Priority order: Marketing, Product, Engineering, Research, Sales up top.
 *  Then the rest in a sensible business-ops order. Anything not listed
 *  falls through to alphabetical. */
const CATEGORY_ORDER = [
  "Popular",
  "Marketing",
  "Public-facing",
  "Product",
  "Engineering",
  "Research",
  "Sales",
  "Operations",
  "Design",
  "Analytics",
  "Finance",
  "Legal",
  "People",
  "Specialist",
];

/** Fisher-Yates in-place shuffle. Used to randomise within-category tile
 *  order on each gallery mount so operators see a fresh mix every visit
 *  (Popular is curated and never shuffled). Memoisation in the caller
 *  keeps the order stable across re-renders within one mount. */
function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function buildGalleryRows(all: TemplateSummary[], filter: ForgeFilter | null): GalleryRowData[] {
  const filtered = applyFilter(all, filter);

  // Group by category (or "Other" fallback). Shuffle within each
  // category so each page load surfaces a different set of "first
  // three tiles" per row. Popular stays curated in its declared order.
  const byCategory = new Map<string, TemplateSummary[]>();
  for (const t of filtered) {
    const cat = normaliseCategory(t.category);
    const arr = byCategory.get(cat) ?? [];
    arr.push(t);
    byCategory.set(cat, arr);
  }
  for (const [cat, tiles] of byCategory) {
    if (cat !== "Popular") shuffleInPlace(tiles);
  }

  // Always show Popular row first when the filter isn't active -- curated list.
  const rows: GalleryRowData[] = [];
  if (!filter || (!filter.query && !filter.domains?.length && !filter.templateIds?.length)) {
    const popularTiles = POPULAR_TEMPLATE_IDS
      .map((id) => filtered.find((t) => t.id === id))
      .filter((t): t is TemplateSummary => !!t);
    rows.push({ category: "Popular", tiles: popularTiles });
  }

  // Then remaining categories in preferred order, then anything else alphabetically.
  const seen = new Set<string>();
  for (const cat of CATEGORY_ORDER) {
    if (cat === "Popular") continue;
    const tiles = byCategory.get(cat);
    if (tiles && tiles.length > 0) {
      rows.push({ category: cat, tiles });
      seen.add(cat);
    }
  }
  const remaining = [...byCategory.keys()].filter((c) => !seen.has(c) && c !== "Popular").sort();
  for (const cat of remaining) {
    rows.push({ category: cat, tiles: byCategory.get(cat)! });
  }

  return rows;
}

function normaliseCategory(raw: string): string {
  if (!raw) return "Other";
  // Title-case first letter for display. Pack yaml already uses title case
  // ("Writing", "Design"), but user-added simple templates may use "general".
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function applyFilter(all: TemplateSummary[], filter: ForgeFilter | null): TemplateSummary[] {
  if (!filter) return all;
  const { query, domains, templateIds } = filter;
  // The primary matching surface is the forge_templates search (a verbose
  // context_search): main searches, reasons over the returned sections, and
  // passes the winning ids in via `templateIds`. `query` here is a
  // plain-text fallback for a literal typed string -- tokenised substring
  // AND-match across the core fields plus the content `searchText` haystack
  // (skills / capabilities / role text / knowledge).
  const tokens = query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  return all.filter((t) => {
    if (templateIds?.length && !templateIds.includes(t.id)) return false;
    if (domains?.length && !domains.includes(t.domain)) return false;
    if (tokens.length) {
      const haystack = `${t.name} ${t.title} ${t.description} ${t.domain} ${t.category} ${t.searchText ?? ""}`.toLowerCase();
      for (const tok of tokens) {
        if (!haystack.includes(tok)) return false;
      }
    }
    return true;
  });
}

interface GalleryRowProps {
  category: string;
  tiles: TemplateSummary[];
  onSelectTemplate: (id: string) => void;
}

function GalleryRow({
  category,
  tiles,
  onSelectTemplate,
}: GalleryRowProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollAffordances = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    updateScrollAffordances();
    el.addEventListener("scroll", updateScrollAffordances, { passive: true });
    const ro = new ResizeObserver(updateScrollAffordances);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", updateScrollAffordances);
      ro.disconnect();
    };
  }, [updateScrollAffordances, tiles.length]);

  const scrollByTiles = useCallback((direction: 1 | -1) => {
    const el = scrollerRef.current;
    if (!el) return;
    // A tile is 448px wide + 16px gap -- scroll 2 tiles at a time.
    el.scrollBy({ left: direction * (448 + 16) * 2, behavior: "smooth" });
  }, []);

  return (
    <div className="py-5">
      <div className="px-5 pb-2 flex items-baseline gap-2">
        <h3 className={`text-sm font-semibold tracking-tight flex items-center gap-1.5 ${category === "Public-facing" ? "text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]" : ""}`}>
          {category === "Public-facing" && <Shield className="w-3.5 h-3.5 self-center" />}
          {category}
        </h3>
        <span className="text-[11px] text-muted-foreground">
          {tiles.length} {tiles.length === 1 ? "tile" : "tiles"}
        </span>
      </div>
      <div className="relative group/row px-5">
        {canScrollLeft && (
          <button
            onClick={() => scrollByTiles(-1)}
            aria-label="Scroll left"
            className="absolute left-2 top-[4.5rem] -translate-y-1/2 z-10 w-12 h-12 rounded-full bg-foreground text-background hover:scale-110 shadow-xl flex items-center justify-center opacity-0 group-hover/row:opacity-100 transition-opacity duration-300"
          >
            <ChevronLeft className="w-6 h-6" strokeWidth={2.5} />
          </button>
        )}
        {canScrollRight && (
          <button
            onClick={() => scrollByTiles(1)}
            aria-label="Scroll right"
            className="absolute right-2 top-[4.5rem] -translate-y-1/2 z-10 w-12 h-12 rounded-full bg-foreground text-background hover:scale-110 shadow-xl flex items-center justify-center opacity-0 group-hover/row:opacity-100 transition-opacity duration-300"
          >
            <ChevronRight className="w-6 h-6" strokeWidth={2.5} />
          </button>
        )}
        <div
          ref={scrollerRef}
          className="flex gap-4 overflow-x-auto pb-1 scroll-smooth [&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-transparent [&::-webkit-scrollbar-thumb]:transition-colors [&::-webkit-scrollbar-thumb]:duration-200 group-hover/row:[&::-webkit-scrollbar-thumb]:bg-foreground [scrollbar-color:transparent_transparent] group-hover/row:[scrollbar-color:hsl(var(--foreground))_transparent]"
        >
        {tiles.map((t) => (
          <GalleryTile key={t.id} template={t} onSelect={() => onSelectTemplate(t.id)} />
        ))}
        </div>
      </div>
    </div>
  );
}

function GalleryTile({ template, onSelect }: { template: TemplateSummary; onSelect: () => void }) {
  return (
    <button
      onClick={onSelect}
      className="shrink-0 w-[28rem] h-36 rounded-xl border border-border bg-card hover:border-primary hover:shadow-md transition-all overflow-hidden flex items-stretch text-left group"
    >
      <div className="w-36 h-36 shrink-0 relative bg-muted/40 overflow-hidden">
        {template.avatarDataUrl ? (
          <img
            src={template.avatarDataUrl}
            alt=""
            className="w-full h-full object-cover group-hover:scale-105 transition-transform"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-3xl">
            {template.emoji || "\u{1F916}"}
          </div>
        )}
        {template.sandbox && (
          <span className="absolute bottom-0.5 left-0.5 p-1 rounded-xl bg-amber-100/90 dark:bg-amber-900/60 text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))] shadow-sm" title="Customer-facing">
            <Shield className="w-4 h-4" />
          </span>
        )}
      </div>
      <div className="flex-1 min-w-0 px-3 py-2.5 flex flex-col justify-center">
        <div className={`text-base font-semibold truncate ${template.sandbox ? "text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]" : ""}`}>{template.name || template.title}</div>
        <div className="text-sm text-muted-foreground truncate">{template.title}</div>
        {template.description && (
          <div className="text-xs text-muted-foreground mt-1 line-clamp-3 leading-snug">
            {template.description}
          </div>
        )}
      </div>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Preview view
// ---------------------------------------------------------------------------

interface ForgePreviewProps {
  templateId: string;
  fetchTemplate: (id: string) => Promise<TemplateFull | null>;
  onBack: () => void;
  onPublishSummary: (t: TemplateFull) => void;
}

function ForgePreview({
  templateId,
  fetchTemplate,
  onBack,
  onPublishSummary,
}: ForgePreviewProps) {
  const [template, setTemplate] = useState<TemplateFull | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchTemplate(templateId)
      .then((t) => {
        if (cancelled) return;
        setTemplate(t);
        // Mirror the loaded template into the context so the chat rider
        // always has rich info on what the operator is looking at -- even
        // if they landed here via session restore (not a gallery click).
        if (t) onPublishSummary(t);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [templateId, fetchTemplate, onPublishSummary]);

  const displayTemplate = template;

  if (loading && !displayTemplate) {
    return <ForgePreviewSkeleton />;
  }
  if (!displayTemplate) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
        <span>Couldn't load that template.</span>
        <button onClick={onBack} className="text-primary hover:underline">
          Back to gallery
        </button>
      </div>
    );
  }

  return <ForgeOrbitPreview template={displayTemplate} />;
}


// ---------------------------------------------------------------------------
// Skeleton loaders
// ---------------------------------------------------------------------------

/** Gallery skeleton: 3 rows of tile-shaped shimmer blocks. Same dimensions
 *  as real tiles so the layout doesn't jump when templates arrive. */
function ForgeGallerySkeleton() {
  return (
    <QuietScroller frameClassName="flex-1" className="overflow-y-auto" aria-busy="true" aria-label="Loading templates">
      {[0, 1, 2].map((row) => (
        <div key={row} className="py-3">
          <div className="px-5 pb-2 flex items-baseline gap-2">
            <div className="h-4 w-20 rounded bg-muted animate-pulse" />
            <div className="h-3 w-10 rounded bg-muted/60 animate-pulse" />
          </div>
          <div className="flex gap-3 overflow-hidden px-5 pb-1">
            {[0, 1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="shrink-0 w-[28rem] h-36 rounded-xl border border-border bg-card flex items-stretch overflow-hidden"
              >
                <div className="w-36 h-36 shrink-0 bg-muted animate-pulse" />
                <div className="flex-1 min-w-0 px-3 py-2.5 flex flex-col justify-center gap-1.5">
                  <div className="h-4 w-36 rounded bg-muted animate-pulse" />
                  <div className="h-3.5 w-24 rounded bg-muted/60 animate-pulse" />
                  <div className="h-3 w-full rounded bg-muted/50 animate-pulse mt-0.5" />
                  <div className="h-3 w-5/6 rounded bg-muted/50 animate-pulse" />
                  <div className="h-3 w-2/3 rounded bg-muted/50 animate-pulse" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </QuietScroller>
  );
}

/** Preview skeleton: mirrors the real card layout (avatar + headline +
 *  masonry cards) so the jump is minimal when the
 *  template arrives. */
function ForgePreviewSkeleton() {
  const skeletonHeights = ["h-48", "h-64", "h-40", "h-72", "h-52", "h-36", "h-56"];

  return (
    <div className="flex-1 flex flex-col min-h-0" aria-busy="true" aria-label="Loading template">
      <QuietScroller frameClassName="flex-1" className="overflow-y-auto">
        <div className="px-5 pt-5 pb-3 flex items-start gap-4">
          <div className="w-28 h-28 rounded-lg bg-muted animate-pulse shrink-0" />
          <div className="flex-1 min-w-0 space-y-2 pt-1">
            <div className="h-5 w-40 rounded bg-muted animate-pulse" />
            <div className="h-3.5 w-28 rounded bg-muted/60 animate-pulse" />
            <div className="h-3 w-full rounded bg-muted/50 animate-pulse" />
            <div className="h-3 w-5/6 rounded bg-muted/50 animate-pulse" />
          </div>
        </div>
        <div className="border-t border-border px-5 pb-4 pt-4">
          <div className="columns-1 md:columns-2 lg:columns-3 [column-gap:1rem]">
            {skeletonHeights.map((height, index) => (
              <div
                key={index}
                className="mb-4 inline-block w-full overflow-hidden rounded-[1.35rem] border border-border bg-card/70 shadow-sm [break-inside:avoid]"
              >
                <div className="h-11 bg-muted/70 animate-pulse" />
                <div className="p-4">
                  <div className={`rounded-lg bg-muted/40 animate-pulse ${height}`} />
                </div>
              </div>
            ))}
          </div>
        </div>
      </QuietScroller>
    </div>
  );
}
