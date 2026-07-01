/**
 * Forge pane -- right-panel surface for the gallery-first agent creation flow.
 *
 * Three active modes:
 *
 *   gallery   -- horizontal sliding rows of template tiles, grouped by
 *                category. Top row is "Popular" and starts with a
 *                "Create new" blank tile. Clicking a tile flips to preview.
 *   preview   -- full card of one template (avatar, personality, approach,
 *                role, skills). "Forge this" seeds the editable draft card.
 *                Main can stash pre-build overrides (sandbox, channel,
 *                owner, identity fields) in a preview-overrides buffer via
 *                `forge.set_field` while the pane is in preview; those values
 *                get merged into the seeded draft when the operator starts
 *                building. Overrides reset on template change.
 *   blank /
 *   building  -- editable draft cards rendered with the same visual language
 *                as preview. "Create new" opens an empty draft card; template
 *                preview opens a seeded draft card. The bottom "Create agent"
 *                button commits via `agent.forge.commit`.
 *
 * See planning/forge-redesign/README.md for the full design.
 */

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Shield,
  Shuffle,
  Sparkles,
  Star,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { GatewayContext } from "@/gateway/store";
import { panelCommandBus, type PanelCommand } from "@/components/flowdown/panelCommandBus";
import { forgeContextBus } from "./forgeContextBus";
import {
  useRightPanel,
  type ForgeFilter,
} from "./RightPanelContext";

// ---------------------------------------------------------------------------
// Types (mirror plugin/src/template-registry.ts summary + full shapes)
// ---------------------------------------------------------------------------

interface TemplateSummary {
  id: string;
  name: string;
  title: string;
  domain: string;
  description: string;
  emoji: string;
  category: string;
  source: "bundled" | "user";
  format: "simple" | "pack";
  sandbox?: boolean;
  avatarDataUrl?: string;
}

interface TemplateFull extends TemplateSummary {
  body: string;
  roleSections?: Record<string, string>;
  sectionOrder?: string[];
  skills?: {
    forceLoaded?: string[];
    hinted?: string[];
    meta?: Record<string, { name?: string; description?: string; emoji?: string }>;
  };
  sandbox?: boolean;
  owner?: string;
  channel?: string;
  capabilities?: string[];
  strengths?: string;
  antiPatterns?: string[];
  knowledge?: Array<{ path: string; content: string }>;
  tools?: unknown[];
  credit?: string;
  sourceUrl?: string;
  sourceProject?: string;
}

/** Shuffleable emoji set for the avatar tile (used when a template has no
 *  avatar image or the operator starts blank). */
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

type PreviewCardTheme = {
  shell: string;
  header: string;
  badge: string;
  marker: string;
};

const PREVIEW_CARD_THEMES: Record<string, PreviewCardTheme> = {
  default: {
    shell: "border-border/80 bg-card/90",
    header: "border-b border-border/70 bg-secondary/70 text-foreground",
    badge: "bg-background/80 text-muted-foreground ring-1 ring-border/70",
    marker: "bg-secondary text-foreground",
  },
  forcedSkills: {
    shell: "border-rose-300/70 bg-rose-50/70 dark:border-rose-900/70 dark:bg-rose-950/25",
    header: "border-b border-rose-300/70 bg-rose-200/80 text-rose-950 dark:border-rose-800 dark:bg-rose-900/80 dark:text-rose-50",
    badge: "bg-rose-950/10 text-rose-900 ring-1 ring-rose-400/40 dark:bg-white/10 dark:text-rose-50 dark:ring-rose-500/40",
    marker: "bg-rose-200 text-rose-900 dark:bg-rose-900 dark:text-rose-100",
  },
  availableSkills: {
    shell: "border-amber-300/70 bg-amber-50/70 dark:border-amber-900/70 dark:bg-amber-950/25",
    header: "border-b border-amber-300/70 bg-amber-200/80 text-amber-950 dark:border-amber-800 dark:bg-amber-900/75 dark:text-amber-50",
    badge: "bg-amber-950/10 text-amber-900 ring-1 ring-amber-400/40 dark:bg-white/10 dark:text-amber-50 dark:ring-amber-500/40",
    marker: "bg-amber-200 text-amber-900 dark:bg-amber-900 dark:text-amber-100",
  },
  personality: {
    shell: "border-emerald-300/70 bg-emerald-50/70 dark:border-emerald-900/70 dark:bg-emerald-950/25",
    header: "border-b border-emerald-300/70 bg-emerald-200/80 text-emerald-950 dark:border-emerald-800 dark:bg-emerald-900/80 dark:text-emerald-50",
    badge: "bg-emerald-950/10 text-emerald-900 ring-1 ring-emerald-400/40 dark:bg-white/10 dark:text-emerald-50 dark:ring-emerald-500/40",
    marker: "bg-emerald-200 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100",
  },
  approach: {
    shell: "border-sky-300/70 bg-sky-50/70 dark:border-sky-900/70 dark:bg-sky-950/25",
    header: "border-b border-sky-300/70 bg-sky-200/80 text-sky-950 dark:border-sky-800 dark:bg-sky-900/80 dark:text-sky-50",
    badge: "bg-sky-950/10 text-sky-900 ring-1 ring-sky-400/40 dark:bg-white/10 dark:text-sky-50 dark:ring-sky-500/40",
    marker: "bg-sky-200 text-sky-900 dark:bg-sky-900 dark:text-sky-100",
  },
  strengths: {
    shell: "border-teal-300/70 bg-teal-50/70 dark:border-teal-900/70 dark:bg-teal-950/25",
    header: "border-b border-teal-300/70 bg-teal-200/80 text-teal-950 dark:border-teal-800 dark:bg-teal-900/80 dark:text-teal-50",
    badge: "bg-teal-950/10 text-teal-900 ring-1 ring-teal-400/40 dark:bg-white/10 dark:text-teal-50 dark:ring-teal-500/40",
    marker: "bg-teal-200 text-teal-900 dark:bg-teal-900 dark:text-teal-100",
  },
  capabilities: {
    shell: "border-blue-300/70 bg-blue-50/70 dark:border-blue-900/70 dark:bg-blue-950/25",
    header: "border-b border-blue-300/70 bg-blue-200/80 text-blue-950 dark:border-blue-800 dark:bg-blue-900/80 dark:text-blue-50",
    badge: "bg-blue-950/10 text-blue-900 ring-1 ring-blue-400/40 dark:bg-white/10 dark:text-blue-50 dark:ring-blue-500/40",
    marker: "bg-blue-200 text-blue-900 dark:bg-blue-900 dark:text-blue-100",
  },
  antiPatterns: {
    shell: "border-orange-300/70 bg-orange-50/70 dark:border-orange-900/70 dark:bg-orange-950/25",
    header: "border-b border-orange-300/70 bg-orange-200/80 text-orange-950 dark:border-orange-800 dark:bg-orange-900/80 dark:text-orange-50",
    badge: "bg-orange-950/10 text-orange-900 ring-1 ring-orange-400/40 dark:bg-white/10 dark:text-orange-50 dark:ring-orange-500/40",
    marker: "bg-orange-200 text-orange-900 dark:bg-orange-900 dark:text-orange-100",
  },
  knowledge: {
    shell: "border-violet-300/70 bg-violet-50/70 dark:border-violet-900/70 dark:bg-violet-950/25",
    header: "border-b border-violet-300/70 bg-violet-200/80 text-violet-950 dark:border-violet-800 dark:bg-violet-900/80 dark:text-violet-50",
    badge: "bg-violet-950/10 text-violet-900 ring-1 ring-violet-400/40 dark:bg-white/10 dark:text-violet-50 dark:ring-violet-500/40",
    marker: "bg-violet-200 text-violet-900 dark:bg-violet-900 dark:text-violet-100",
  },
  tools: {
    shell: "border-indigo-300/70 bg-indigo-50/70 dark:border-indigo-900/70 dark:bg-indigo-950/25",
    header: "border-b border-indigo-300/70 bg-indigo-200/80 text-indigo-950 dark:border-indigo-800 dark:bg-indigo-900/80 dark:text-indigo-50",
    badge: "bg-indigo-950/10 text-indigo-900 ring-1 ring-indigo-400/40 dark:bg-white/10 dark:text-indigo-50 dark:ring-indigo-500/40",
    marker: "bg-indigo-200 text-indigo-900 dark:bg-indigo-900 dark:text-indigo-100",
  },
  channel: {
    shell: "border-cyan-300/70 bg-cyan-50/70 dark:border-cyan-900/70 dark:bg-cyan-950/25",
    header: "border-b border-cyan-300/70 bg-cyan-200/80 text-cyan-950 dark:border-cyan-800 dark:bg-cyan-900/80 dark:text-cyan-50",
    badge: "bg-cyan-950/10 text-cyan-900 ring-1 ring-cyan-400/40 dark:bg-white/10 dark:text-cyan-50 dark:ring-cyan-500/40",
    marker: "bg-cyan-200 text-cyan-900 dark:bg-cyan-900 dark:text-cyan-100",
  },
  source: {
    shell: "border-stone-300/70 bg-stone-50/80 dark:border-stone-800 dark:bg-stone-950/25",
    header: "border-b border-stone-300/70 bg-stone-200/80 text-stone-950 dark:border-stone-700 dark:bg-stone-900/80 dark:text-stone-50",
    badge: "bg-stone-950/10 text-stone-900 ring-1 ring-stone-400/40 dark:bg-white/10 dark:text-stone-50 dark:ring-stone-500/40",
    marker: "bg-stone-200 text-stone-900 dark:bg-stone-900 dark:text-stone-100",
  },
};

function titleCaseSection(sectionKey: string): string {
  const trimmed = sectionKey.replace(/^_+/, "").trim();
  const lowered = trimmed.toLowerCase();
  if (lowered === "anti_patterns" || lowered === "anti-patterns") return "Anti-patterns";
  if (lowered === "wont_do" || lowered === "won't_do") return "Won't do";
  return trimmed
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function looksLikeSkillSlug(value: string): boolean {
  return /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(value.trim());
}

function formatSkillToken(token: string): string {
  const specialTokens: Record<string, string> = {
    ai: "AI",
    api: "API",
    crm: "CRM",
    cro: "CRO",
    devops: "DevOps",
    ga4: "GA4",
    hr: "HR",
    icp: "ICP",
    qa: "QA",
    pr: "PR",
    revops: "RevOps",
    seo: "SEO",
    sre: "SRE",
    ui: "UI",
    ux: "UX",
    vfx: "VFX",
    youtube: "YouTube",
    linkedin: "LinkedIn",
    tiktok: "TikTok",
  };
  const lowered = token.toLowerCase();
  if (specialTokens[lowered]) return specialTokens[lowered];
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function formatSkillTitle(slug: string, explicitName?: string): string {
  const trimmedName = explicitName?.trim();
  const source = trimmedName && !looksLikeSkillSlug(trimmedName) ? trimmedName : slug;
  return source
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(formatSkillToken)
    .join(" ");
}

function previewThemeForSection(sectionKey: string): PreviewCardTheme {
  const lowered = sectionKey.replace(/^_+/, "").toLowerCase();
  if (lowered === "personality") return PREVIEW_CARD_THEMES.personality;
  if (lowered === "approach") return PREVIEW_CARD_THEMES.approach;
  if (lowered === "strengths") return PREVIEW_CARD_THEMES.strengths;
  if (lowered === "capabilities") return PREVIEW_CARD_THEMES.capabilities;
  if (lowered === "knowledge") return PREVIEW_CARD_THEMES.knowledge;
  if (lowered === "guardrails" || lowered === "anti_patterns" || lowered === "anti-patterns" || lowered === "wont_do" || lowered === "won't_do") {
    return PREVIEW_CARD_THEMES.antiPatterns;
  }
  return PREVIEW_CARD_THEMES.default;
}

function MarkdownCardBody({ content }: { content: string }) {
  return (
    <div className="prose prose-sm prose-neutral dark:prose-invert max-w-none text-sm leading-6 prose-headings:mt-0 prose-headings:mb-2 prose-headings:text-sm prose-headings:font-semibold prose-headings:leading-6 prose-p:my-2 prose-p:text-sm prose-p:leading-6 prose-ul:my-2 prose-ol:my-2 prose-li:my-1 prose-li:text-sm prose-li:leading-6 prose-blockquote:border-l-border prose-blockquote:text-muted-foreground prose-strong:text-foreground">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
    </div>
  );
}

function PreviewCard({
  title,
  theme,
  headerAside,
  className,
  children,
}: {
  title: string;
  theme: PreviewCardTheme;
  headerAside?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`mb-4 inline-block w-full overflow-hidden rounded-xl border shadow-sm shadow-black/5 [break-inside:avoid] dark:shadow-black/20 ${theme.shell} ${className ?? ""}`}>
      <div className={`flex h-8 items-center justify-between gap-2 px-3 ${theme.header}`}>
        <h4 className="min-w-0 flex-1 truncate text-[10px] font-semibold uppercase leading-none tracking-[0.14em] text-current">{title}</h4>
        {headerAside ? <div className="flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden leading-none">{headerAside}</div> : null}
      </div>
      <div className="px-3 py-3">
        {children}
      </div>
    </section>
  );
}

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
      draft: null,
      filter: forgeFilter,
      selectedTemplate: currentSelectedTemplate,
    });
  }

  // Publish the same state to the SERVER via `forge.session.state` RPC
  // (debounced). Custom-prompt mode drops the client's extraSystemPrompt,
  // so the server's before_prompt_build hook reads this stored state
  // when composing the system prompt's Forge directive.
  const sessionKeyForForge = forgeContextBus.read() ? (() => {
    // Best-effort: derive from the URL since the RightPanelContext
    // doesn't carry the sessionKey. window.location works here.
    try {
      const url = new URL(window.location.href);
      const chatPath = url.pathname.match(/\/chat\/(.+)/)?.[1] ?? "";
      return chatPath.replaceAll("/", ":");
    } catch { return ""; }
  })() : "";
  useEffect(() => {
    if (!gw || !sessionKeyForForge) return;
    const t = window.setTimeout(() => {
      gw.request("forge.session.state", {
        sessionKey: sessionKeyForForge,
        mode: forgeMode,
        selectedTemplate: currentSelectedTemplate,
        filter: forgeFilter,
        draft: null,
      }).catch(() => {});
    }, 200);
    return () => window.clearTimeout(t);
  }, [gw, sessionKeyForForge, forgeMode, forgeFilter, currentSelectedTemplate]);

  // NOTE: deliberately no unmount-clear. ForgePane gets remounted when
  // the chat session resolves (runtimeKey flips in Index.tsx on first
  // message), and clearing the bus during that brief unmount races the
  // rider, which then sends an empty snapshot. The rider separately
  // guards on state.tool === "forge" so stale bus data can't leak into
  // non-Forge sessions.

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
  // Render
  // -------------------------------------------------------------------------

  const headerTitle = forgeMode === "gallery" ? "Pick an agent" : "Preview";

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border bg-card px-4 py-2.5">
        <div className="flex items-center gap-2">
          {forgeMode !== "gallery" && (
            <button
              onClick={backToGallery}
              className="p-1 rounded-xl text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              title="Back to gallery"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}
          <span className="relative inline-flex items-baseline text-base font-semibold">
            {headerTitle}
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
        </div>
        <button
          onClick={onClose}
          className="p-1 rounded-xl text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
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
  const rows = useMemo(() => {
    if (!templates) return [];
    return buildGalleryRows(templates, filter);
  }, [templates, filter]);

  const hasFilter = !!(filter && (filter.query || filter.domains?.length || filter.templateIds?.length));

  if (templatesLoading && !templates) {
    return <ForgeGallerySkeleton />;
  }

  return (
    <div className="flex-1 overflow-y-auto">
      {hasFilter && (
        <div className="px-5 py-2 border-b border-border bg-primary/5 flex items-center gap-2 text-xs">
          <Sparkles className="w-3 h-3 text-primary" />
          <span className="flex-1 truncate">
            Filtered {filter?.query ? `on "${filter.query}"` : ""}
            {filter?.domains?.length ? ` in ${filter.domains.join(", ")}` : ""}
          </span>
          <button
            onClick={onClearFilter}
            className="text-primary hover:underline"
          >
            Show all
          </button>
        </div>
      )}

      {hasFilter ? (
        rows.length > 0 && (
          <div className="flex flex-wrap gap-4 px-5 py-5">
            {rows.flatMap((row) => row.tiles).map((t) => (
              <GalleryTile key={t.id} template={t} onSelect={() => onSelectTemplate(t.id)} />
            ))}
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

      {rows.length === 0 && (
        <div className="p-8 text-center text-sm text-muted-foreground">
          No templates match.
          {hasFilter && (
            <>
              {" "}
              <button onClick={onClearFilter} className="text-primary hover:underline">
                Show all
              </button>
            </>
          )}
        </div>
      )}
    </div>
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
  // The primary matching surface is CATALOGUE.md: main reads it, reasons
  // about intent, and passes the winning ids in via `templateIds`. `query`
  // here is a plain-text fallback for a literal typed string -- tokenised
  // substring match across the core fields, no skills/capabilities haystack.
  // If this ever feels too shallow, the fix is upstream in main, not here.
  const tokens = query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  return all.filter((t) => {
    if (templateIds?.length && !templateIds.includes(t.id)) return false;
    if (domains?.length && !domains.includes(t.domain)) return false;
    if (tokens.length) {
      const haystack = `${t.name} ${t.title} ${t.description} ${t.domain} ${t.category}`.toLowerCase();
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

  const sections = displayTemplate.roleSections ?? {};
  const order = displayTemplate.sectionOrder ?? Object.keys(sections);
  const visibleSections = order.filter((k) => k !== "_preamble" && sections[k]?.trim());
  const previewCards: ReactNode[] = [];

  if (displayTemplate.skills?.forceLoaded?.length) {
    for (const slug of displayTemplate.skills.forceLoaded) {
      const meta = displayTemplate.skills?.meta?.[slug];
      previewCards.push(
        <PreviewCard
          key={`forced-${slug}`}
          title="Primary skill"
          theme={PREVIEW_CARD_THEMES.forcedSkills}
          headerAside={(
            <Star className="h-3 w-3 fill-current text-rose-700 dark:text-rose-200" />
          )}
        >
          <div className="min-w-0 space-y-1 text-sm leading-6">
            <div className="break-words font-semibold text-foreground">{formatSkillTitle(slug, meta?.name)}</div>
            {meta?.description ? (
              <p className="text-foreground/80">{meta.description}</p>
            ) : null}
          </div>
        </PreviewCard>,
      );
    }
  }

  if (displayTemplate.skills?.hinted?.length) {
    for (const slug of displayTemplate.skills.hinted) {
      const meta = displayTemplate.skills?.meta?.[slug];
      previewCards.push(
        <PreviewCard
          key={`available-${slug}`}
          title="Skill"
          theme={PREVIEW_CARD_THEMES.availableSkills}
        >
          <div className="min-w-0 space-y-1 text-sm leading-6">
            <div className="break-words font-semibold text-foreground">{formatSkillTitle(slug, meta?.name)}</div>
            {meta?.description ? (
              <p className="text-foreground/80">{meta.description}</p>
            ) : null}
          </div>
        </PreviewCard>,
      );
    }
  }

  for (const key of visibleSections) {
    previewCards.push(
      <PreviewCard
        key={key}
        title={titleCaseSection(key)}
        theme={previewThemeForSection(key)}
      >
        <MarkdownCardBody content={sections[key].trim()} />
      </PreviewCard>,
    );
  }

  if (displayTemplate.strengths && displayTemplate.strengths.trim() && displayTemplate.strengths.trim() !== displayTemplate.description.trim()) {
    previewCards.push(
      <PreviewCard
        key="strengths"
        title="Strengths"
        theme={PREVIEW_CARD_THEMES.strengths}
      >
        <MarkdownCardBody content={displayTemplate.strengths.trim()} />
      </PreviewCard>,
    );
  }

  if (displayTemplate.capabilities?.length) {
    previewCards.push(
      <PreviewCard
        key="capabilities"
        title="Capabilities"
        theme={PREVIEW_CARD_THEMES.capabilities}
      >
        <ul className="space-y-1.5 pl-5 text-sm leading-6 marker:text-blue-600 dark:marker:text-blue-300">
          {displayTemplate.capabilities.map((capability, index) => (
            <li key={index}>{capability}</li>
          ))}
        </ul>
      </PreviewCard>,
    );
  }

  if (displayTemplate.antiPatterns?.length) {
    previewCards.push(
      <PreviewCard
        key="anti-patterns"
        title="Won't do"
        theme={PREVIEW_CARD_THEMES.antiPatterns}
      >
        <ul className="space-y-1.5 pl-5 text-sm leading-6 text-foreground/85 marker:text-[hsl(var(--status-warn))] dark:marker:text-[hsl(var(--status-warn))]">
          {displayTemplate.antiPatterns.map((pattern, index) => (
            <li key={index}>{pattern}</li>
          ))}
        </ul>
      </PreviewCard>,
    );
  }

  if (displayTemplate.knowledge?.length) {
    for (const file of displayTemplate.knowledge) {
      previewCards.push(
        <PreviewCard
          key={`knowledge-${file.path}`}
          title="Knowledge"
          theme={PREVIEW_CARD_THEMES.knowledge}
        >
          <div className="space-y-1 text-sm leading-6">
            <div className="font-semibold text-foreground">{file.path.replace(/^KNOWLEDGE\//, "")}</div>
            {file.content.trim() ? (
              <p className="line-clamp-4 text-muted-foreground">{file.content.trim()}</p>
            ) : null}
          </div>
        </PreviewCard>,
      );
    }
  }

  if (displayTemplate.tools?.length) {
    previewCards.push(
      <PreviewCard
        key="tools"
        title="Pending tools"
        theme={PREVIEW_CARD_THEMES.tools}
      >
        <p className="text-sm leading-6 text-foreground/85">
          {displayTemplate.tools.length} dynamic tool{displayTemplate.tools.length === 1 ? "" : "s"} bundled. These are not auto-installed. Main walks you through review before anything lands.
        </p>
      </PreviewCard>,
    );
  }

  if (displayTemplate.sandbox && displayTemplate.channel) {
    previewCards.push(
      <PreviewCard
        key="channel"
        title="Channel"
        theme={PREVIEW_CARD_THEMES.channel}
      >
        <div className="inline-flex rounded-xl border border-cyan-200/70 bg-white/65 px-3 py-2 text-sm font-mono dark:border-cyan-900/70 dark:bg-black/10">
          {displayTemplate.channel}
        </div>
      </PreviewCard>,
    );
  }

  if (displayTemplate.credit || displayTemplate.sourceProject || displayTemplate.sourceUrl) {
    previewCards.push(
      <PreviewCard
        key="source"
        title="Source"
        theme={PREVIEW_CARD_THEMES.source}
      >
        <div className="space-y-1.5 text-sm leading-6">
          {displayTemplate.credit ? <div><span className="font-semibold text-foreground">Credit:</span> {displayTemplate.credit}</div> : null}
          {displayTemplate.sourceProject ? <div><span className="font-semibold text-foreground">Project:</span> <span className="font-mono">{displayTemplate.sourceProject}</span></div> : null}
          {displayTemplate.sourceUrl ? (
            <div>
              <span className="font-semibold text-foreground">URL:</span>{" "}
              <a href={displayTemplate.sourceUrl} target="_blank" rel="noopener noreferrer" className="break-all text-primary hover:underline">
                {displayTemplate.sourceUrl}
              </a>
            </div>
          ) : null}
        </div>
      </PreviewCard>,
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex-1 overflow-y-auto">
        {/* Header band: avatar + name/title + sandbox pill */}
        <div className="px-5 pt-5 pb-3 flex items-start gap-4">
          <div className="w-28 h-28 rounded-lg overflow-hidden border-2 border-border bg-muted/30 flex items-center justify-center shrink-0">
            {displayTemplate.avatarDataUrl ? (
              <img src={displayTemplate.avatarDataUrl} alt="" className="w-full h-full object-cover" />
            ) : (
              <span className="text-6xl">{displayTemplate.emoji || "\u{1F916}"}</span>
            )}
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-xl font-semibold truncate">
              {displayTemplate.name || displayTemplate.title}
            </div>
            <div className="text-sm text-muted-foreground truncate">{displayTemplate.title}</div>
            {displayTemplate.sandbox && (
              <div className="mt-2 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-950/30 border border-amber-300/70 dark:border-amber-800 text-[11px] text-amber-900 dark:text-amber-200">
                <Shield className="w-3 h-3" />
                Customer-facing
              </div>
            )}
            {displayTemplate.description && (
              <p className="mt-2 text-sm text-foreground/80 leading-snug">{displayTemplate.description}</p>
            )}
          </div>
        </div>

        {previewCards.length > 0 && (
          <div className="border-t border-border px-5 pb-4 pt-4">
            <div className="columns-1 md:columns-2 lg:columns-3 [column-gap:1rem]">
              {previewCards}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}


// ---------------------------------------------------------------------------
// Skeleton loaders
// ---------------------------------------------------------------------------

/** Gallery skeleton: 3 rows of tile-shaped shimmer blocks. Same dimensions
 *  as real tiles so the layout doesn't jump when templates arrive. */
function ForgeGallerySkeleton() {
  return (
    <div className="flex-1 overflow-y-auto" aria-busy="true" aria-label="Loading templates">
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
    </div>
  );
}

/** Preview skeleton: mirrors the real card layout (avatar + headline +
 *  masonry cards) so the jump is minimal when the
 *  template arrives. */
function ForgePreviewSkeleton() {
  const skeletonHeights = ["h-48", "h-64", "h-40", "h-72", "h-52", "h-36", "h-56"];

  return (
    <div className="flex-1 flex flex-col min-h-0" aria-busy="true" aria-label="Loading template">
      <div className="flex-1 overflow-y-auto">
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
      </div>
    </div>
  );
}
