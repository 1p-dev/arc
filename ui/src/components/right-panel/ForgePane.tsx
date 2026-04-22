/**
 * Forge pane -- right-panel surface for the gallery-first agent creation flow.
 *
 * Three active modes:
 *
 *   gallery  -- horizontal sliding rows of template tiles, grouped by
 *               category. Top row is "Popular" and starts with a
 *               "Create new" blank tile. Clicking a tile flips to preview.
 *   preview  -- full card of one template (avatar, personality, approach,
 *               role, skills). A "Forge this" button commits directly --
 *               there is no editable card between preview and commit.
 *               Main can stash commit-time overrides (sandbox, channel,
 *               owner) in a preview-overrides buffer via `forge.set_field`
 *               while the pane is in preview; those values get merged on
 *               top of the template-derived draft when the operator
 *               clicks Forge this. Overrides reset on template change.
 *   blank    -- "Create new from scratch" form: Name, Role, Description,
 *               and three ROLE.md section editors. Commits via
 *               `agent.forge.commit` when the operator signals intent in
 *               chat (no form-side button).
 *
 * `forge.start_building` is a legacy no-op from a previous edit-card flow.
 *
 * See planning/forge-redesign/README.md for the full design.
 */

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Hammer,
  Loader2,
  Plus,
  Shield,
  Shuffle,
  Sparkles,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useNavigate } from "react-router-dom";
import { GatewayContext } from "@/gateway/store";
import { panelCommandBus, type PanelCommand } from "@/components/flowdown/panelCommandBus";
import { forgeContextBus } from "./forgeContextBus";
import {
  useRightPanel,
  type AgentDraft,
  type ForgeFilter,
  EMPTY_AGENT_DRAFT,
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
const AVATAR_EMOJI_POOL = [
  "\u{1F4BB}", "\u{270D}\u{FE0F}", "\u{1F3A8}", "\u{1F50D}", "\u{1F6E0}\u{FE0F}",
  "\u{1F4CB}", "\u{1F4AC}", "\u{2753}", "\u{1F9E0}", "\u{1F3AF}",
  "\u{1F9EA}", "\u{1F4CA}", "\u{1F4C8}", "\u{1F5A8}\u{FE0F}", "\u{1F680}",
  "\u{1F3AD}", "\u{1F3AC}", "\u{1F4DA}", "\u{1F4F0}", "\u{1F916}",
];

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
  /** Optional click handler for the Create button. When provided, overrides
   *  the default `agent.forge.commit` invocation -- useful for tests. */
  onForge?: (draft: AgentDraft) => Promise<void> | void;
}

// ---------------------------------------------------------------------------
// Main pane
// ---------------------------------------------------------------------------

export default function ForgePane({ onClose, onForge }: ForgePaneProps) {
  const {
    forgeDraft,
    forgeMode,
    forgeFilter,
    forgeSelectedTemplateId,
    openForge,
    setForgeMode,
    setForgeFilter,
    setForgeSelectedTemplateId,
    setForgeSelectedTemplate,
    updateForgeDraft,
    setForgeDraft,
  } = useRightPanel();
  const gw = useContext(GatewayContext);
  const navigate = useNavigate();

  const [templates, setTemplates] = useState<TemplateSummary[] | null>(null);
  const [templatesLoading, setTemplatesLoading] = useState(false);

  // Publish Forge state to the module-level bus on EVERY render. The
  // `transformUserMessage` in ChatArtifactWorkspace reads the bus
  // synchronously when composing the extraSystemPrompt rider. Publishing
  // during render guarantees the bus is always up to date no matter
  // when React re-renders, and survives HMR module replacement without
  // going stale. Same pattern Flowdown uses, just fired every render.
  const currentSelectedTemplate = (() => {
    const selectedSummary = forgeSelectedTemplateId
      ? templates?.find((t) => t.id === forgeSelectedTemplateId)
      : null;
    if (selectedSummary) {
      return {
        id: selectedSummary.id,
        name: selectedSummary.name,
        title: selectedSummary.title,
        description: selectedSummary.description,
        domain: selectedSummary.domain,
        sandbox: selectedSummary.sandbox,
      };
    }
    return forgeContextBus.read().selectedTemplate ?? null;
  })();
  {
    forgeContextBus.publish({
      mode: forgeMode,
      draft: forgeDraft,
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
        draft: forgeDraft ? {
          id: forgeDraft.id,
          name: forgeDraft.name,
          title: forgeDraft.title,
          description: forgeDraft.description,
          domain: forgeDraft.domain,
          sandbox: forgeDraft.sandbox,
          owner: forgeDraft.owner,
          channel: forgeDraft.channel,
          roleBody: forgeDraft.roleBody,
        } : null,
      }).catch(() => {});
    }, 200);
    return () => window.clearTimeout(t);
  }, [gw, sessionKeyForForge, forgeMode, forgeDraft, forgeFilter, currentSelectedTemplate?.id]);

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

  /** Start from a blank tile. Opens the "blank" form mode -- a simple
   *  three-field form (Personality / Approach / Role) + basics, not the
   *  full building card. Operator fills it in at their own pace; the
   *  chat on the left sees the current form state via the rider and can
   *  help refine. */
  const startBlank = useCallback(() => {
    openForge({});
    setForgeSelectedTemplateId(null);
    setForgeMode("blank");
  }, [openForge, setForgeSelectedTemplateId, setForgeMode]);

  /** Build a draft from the full template record and commit it directly.
   *  No intermediate editor: "Forge this" is a commit, not a step into an
   *  editable card. If the operator wants changes, they handle them on the
   *  agent detail page post-create -- or ask main in chat before clicking. */
  const forgeFromTemplate = useCallback(
    async (templateId: string): Promise<Partial<AgentDraft> | null> => {
      const full = await fetchTemplate(templateId);
      if (!full) {
        toast.error("Couldn't load that template.");
        return null;
      }
      return {
        ...EMPTY_AGENT_DRAFT,
        sourceTemplateId: full.id,
        id: full.id,
        title: full.title,
        name: full.name ?? "",
        description: full.description,
        domain: full.domain,
        emoji: full.emoji,
        roleBody: full.body,
        avatarDataUrl: full.avatarDataUrl,
        sandbox: full.sandbox ?? false,
        owner: full.owner,
        channel: full.channel,
        skills: {
          forceLoaded: full.skills?.forceLoaded ?? [],
          hinted: full.skills?.hinted ?? [],
        },
        knowledge: full.knowledge ?? [],
        tools: full.tools ?? [],
      };
    },
    [fetchTemplate],
  );

  /** Back to gallery from preview or building. */
  const backToGallery = useCallback(() => {
    setForgeMode("gallery");
    setForgeSelectedTemplateId(null);
    setForgeDraft({ ...EMPTY_AGENT_DRAFT, version: 0 });
    // Clear draft so we don't carry stale state
    // (setForgeDraft bumps version and replaces wholesale)
  }, [setForgeMode, setForgeSelectedTemplateId, setForgeDraft]);

  // -------------------------------------------------------------------------
  // Subscribe to LLM-originated forge commands from the panel bus
  // -------------------------------------------------------------------------

  /** Pulsing highlight driven by `forge.highlight` panel commands. */
  const [highlightedSection, setHighlightedSection] = useState<string | null>(null);
  const [commitPrompt, setCommitPrompt] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<Record<string, unknown>>({});

  /** Overrides main accumulates via `forge.set_field` while the pane is in
   *  preview mode. We no longer route operators through an editable building
   *  card, but main still needs a way to pre-set a handful of commit-time
   *  fields that can't come from the pack (sandbox toggle, channel for
   *  customer-facing agents, owner override). These get merged on top of
   *  the template-derived draft when "Forge this" fires. Keyed by the
   *  current `forgeSelectedTemplateId`; if the operator picks a different
   *  template the overrides reset so stale values can't leak across. */
  const [previewOverrides, setPreviewOverrides] = useState<{
    templateId: string | null;
    overrides: Partial<AgentDraft>;
  }>({ templateId: null, overrides: {} });

  useEffect(() => {
    if (!highlightedSection) return;
    const t = setTimeout(() => setHighlightedSection(null), 1400);
    return () => clearTimeout(t);
  }, [highlightedSection]);

  // -------------------------------------------------------------------------
  // Commit (declared before the panel-command subscription so `forgeThis`
  // is available to the effect's dependency array).
  // -------------------------------------------------------------------------

  const [forging, setForging] = useState(false);

  const commitDraft = useCallback(async (draft: Partial<AgentDraft>) => {
    if (onForge) {
      try {
        setForging(true);
        await onForge(draft as AgentDraft);
      } finally {
        setForging(false);
      }
      return;
    }
    if (!gw) {
      toast.error("Not connected to the gateway.");
      return;
    }
    setForging(true);
    try {
      const res = await gw.request("agent.forge.commit", { draft });
      if (res.ok && res.payload) {
        const payload = res.payload as { agentId?: string; created?: boolean; message?: string };
        if (payload.created && payload.agentId) {
          toast.success(payload.message ?? `Agent '${payload.agentId}' created.`);
          navigate(`/agents/${payload.agentId}`);
        } else {
          toast.error(payload.message ?? "Create failed.");
        }
      } else {
        const errPayload = res.error as { message?: string } | undefined;
        toast.error(errPayload?.message ?? "Create failed.");
      }
    } catch (err: any) {
      toast.error(err?.message ?? "Create failed.");
    } finally {
      setForging(false);
    }
  }, [onForge, gw, navigate]);

  /** "Forge this" on the preview card -- build a draft from the pack,
   *  apply any main-requested field overrides (sandbox, channel, owner),
   *  and commit. Overrides are what we're doing instead of an editable
   *  card: main can call `forge.set_field` in preview mode to shape the
   *  commit payload without the operator having to bounce through a form. */
  const forgeThis = useCallback(async () => {
    if (!forgeSelectedTemplateId) return;
    const base = await forgeFromTemplate(forgeSelectedTemplateId);
    if (!base) return;
    const overrides =
      previewOverrides.templateId === forgeSelectedTemplateId
        ? previewOverrides.overrides
        : {};
    await commitDraft({ ...base, ...overrides });
  }, [forgeSelectedTemplateId, forgeFromTemplate, commitDraft, previewOverrides]);

  useEffect(() => {
    const unsub = panelCommandBus.subscribe((cmd: PanelCommand) => {
      if (cmd.kind !== "forge") return;
      switch (cmd.type) {
        case "set_field":
          // In preview mode set_field updates previewOverrides, not the
          // forgeDraft. Building mode is gone; previewOverrides is the
          // buffer main uses to configure commit-time fields (sandbox,
          // channel, owner) before the operator clicks Forge this. Blank
          // mode still writes to forgeDraft directly.
          if (forgeMode === "preview" && forgeSelectedTemplateId) {
            setPreviewOverrides((prev) => {
              const base = prev.templateId === forgeSelectedTemplateId ? prev.overrides : {};
              return {
                templateId: forgeSelectedTemplateId,
                overrides: { ...base, [cmd.field]: cmd.value } as Partial<AgentDraft>,
              };
            });
            setHighlightedSection(cmd.field);
          } else {
            updateForgeDraft({ [cmd.field]: cmd.value } as Partial<AgentDraft>);
          }
          setSuggestions((s) => {
            if (!(cmd.field in s)) return s;
            const { [cmd.field]: _, ...rest } = s;
            return rest;
          });
          break;
        case "add_skill": {
          if (!forgeDraft) break;
          const current = forgeDraft.skills.forceLoaded ?? [];
          if (current.includes(cmd.skill)) break;
          updateForgeDraft({
            skills: { ...forgeDraft.skills, forceLoaded: [...current, cmd.skill] },
          });
          break;
        }
        case "remove_skill": {
          if (!forgeDraft) break;
          const current = forgeDraft.skills.forceLoaded ?? [];
          updateForgeDraft({
            skills: {
              ...forgeDraft.skills,
              forceLoaded: current.filter((s) => s !== cmd.skill),
            },
          });
          break;
        }
        case "suggest":
          setSuggestions((s) => ({ ...s, [cmd.field]: cmd.value }));
          setHighlightedSection(cmd.field);
          break;
        case "highlight":
          setHighlightedSection(cmd.section);
          break;
        case "commit_request":
          setCommitPrompt(cmd.reason ?? "Ready to create?");
          setHighlightedSection("identity");
          break;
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
          // Switching to a different template drops any overrides main
          // accumulated for the previous one.
          setPreviewOverrides({ templateId: null, overrides: {} });
          void selectTemplate(cmd.templateId);
          break;
        case "back_to_gallery":
          setPreviewOverrides({ templateId: null, overrides: {} });
          backToGallery();
          break;
        case "start_building":
          // Legacy no-op. The editable building card is gone; main should
          // use forge.set_field for any overrides and then let the operator
          // press Forge this. If main still fires this, ignore it silently
          // -- older SKILL.md versions referenced this verb.
          break;
      }
    });
    return unsub;
  }, [
    forgeDraft,
    forgeMode,
    forgeSelectedTemplateId,
    updateForgeDraft,
    setForgeFilter,
    selectTemplate,
    backToGallery,
  ]);

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  const headerTitle =
    forgeMode === "gallery" ? "Pick an agent"
    : forgeMode === "preview" ? "Preview"
    : forgeMode === "blank" ? "New agent from scratch"
    : "Forge";

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border bg-card px-4 py-2.5">
        <div className="flex items-center gap-2">
          {forgeMode !== "gallery" && (
            <button
              onClick={backToGallery}
              className="p-1 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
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
          className="p-1 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          title="Close Forge"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Commit prompt banner -- shown on preview when main nudges the
          operator via `forge.commit_request`. */}
      {forgeMode === "preview" && commitPrompt && (
        <div className="border-b border-primary/30 bg-primary/5 px-4 py-2 flex items-center gap-2 text-xs">
          <span className="flex-1 text-foreground/90">{commitPrompt}</span>
          <button
            onClick={() => setCommitPrompt(null)}
            className="p-1 rounded hover:bg-accent text-muted-foreground"
            title="Dismiss"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Mode body */}
      {forgeMode === "gallery" && (
        <ForgeGallery
          templates={templates}
          templatesLoading={templatesLoading}
          filter={forgeFilter}
          onClearFilter={() => setForgeFilter(null)}
          onSelectTemplate={selectTemplate}
          onStartBlank={startBlank}
        />
      )}

      {forgeMode === "preview" && forgeSelectedTemplateId && (
        <ForgePreview
          templateId={forgeSelectedTemplateId}
          fetchTemplate={fetchTemplate}
          onBack={backToGallery}
          onPublishSummary={publishSelectedTemplateSummary}
          onForgeThis={forgeThis}
          forging={forging}
        />
      )}

      {forgeMode === "blank" && forgeDraft && (
        <ForgeBlankForm
          draft={forgeDraft}
          updateDraft={updateForgeDraft}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Blank form: simple 3-area form for Create new
// ---------------------------------------------------------------------------

/**
 * Split a ROLE.md body into the three known sections so the blank form
 * can round-trip without data loss when the operator switches modes.
 * Unknown / extra sections collapse into the last visible field.
 */
function extractSections(roleBody: string): { personality: string; approach: string; role: string } {
  const out = { personality: "", approach: "", role: "" };
  if (!roleBody) return out;
  const lines = roleBody.split(/\r?\n/);
  let current: keyof typeof out | null = null;
  const buf: Record<string, string[]> = { personality: [], approach: [], role: [] };
  for (const line of lines) {
    const m = /^# +(.+?)\s*$/.exec(line);
    if (m) {
      const name = m[1].trim().toLowerCase();
      if (name === "personality") { current = "personality"; continue; }
      if (name === "approach") { current = "approach"; continue; }
      if (name === "role") { current = "role"; continue; }
      current = null;
      continue;
    }
    if (current) buf[current].push(line);
  }
  out.personality = buf.personality.join("\n").trim();
  out.approach = buf.approach.join("\n").trim();
  out.role = buf.role.join("\n").trim();
  return out;
}

function composeRoleBody(s: { personality: string; approach: string; role: string }): string {
  const parts: string[] = [];
  if (s.personality.trim()) parts.push(`# Personality\n\n${s.personality.trim()}`);
  if (s.approach.trim()) parts.push(`# Approach\n\n${s.approach.trim()}`);
  if (s.role.trim()) parts.push(`# Role\n\n${s.role.trim()}`);
  return parts.join("\n\n");
}

interface ForgeBlankFormProps {
  draft: AgentDraft;
  updateDraft: (patch: Partial<AgentDraft>) => void;
}

function ForgeBlankForm({ draft, updateDraft }: ForgeBlankFormProps) {
  const sections = useMemo(() => extractSections(draft.roleBody), [draft.roleBody]);

  const updateSection = useCallback(
    (key: "personality" | "approach" | "role", value: string) => {
      const next = { ...sections, [key]: value };
      updateDraft({ roleBody: composeRoleBody(next) });
    },
    [sections, updateDraft],
  );

  return (
    <>
      <div className="flex-1 overflow-y-auto">
        {/* Basics band: Name + Role share a row on wide viewports, stack
            on narrow. Description spans full width underneath. The audience
            pill sits inline with the header. */}
        <div className="px-5 pt-5 pb-4 space-y-3 border-b border-border">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">
                Name
              </label>
              <input
                value={draft.name}
                onChange={(e) => updateDraft({ name: e.target.value, id: e.target.value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-") })}
                placeholder="e.g. Jake, Mia, Rex"
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
            <div>
              <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">
                Role
              </label>
              <input
                value={draft.title}
                onChange={(e) => updateDraft({ title: e.target.value })}
                placeholder="e.g. Customer Support, Blog Writer, Sales Analyst"
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
          </div>
          <div>
            <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">
              What they do
            </label>
            <textarea
              value={draft.description}
              onChange={(e) => updateDraft({ description: e.target.value })}
              rows={2}
              placeholder="One sentence: what's their job?"
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm resize-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
          <button
            onClick={() => updateDraft({ sandbox: !draft.sandbox })}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border transition-colors ${
              draft.sandbox
                ? "bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200"
                : "bg-accent/40 border-border text-muted-foreground hover:bg-accent"
            }`}
          >
            <Shield className="w-3 h-3" />
            {draft.sandbox ? "Customer-facing" : "Internal"}
          </button>
        </div>

        {/* Personality + Approach share a row on wide viewports; Role body
            spans full width underneath because it tends to be the longest. */}
        <div className="px-5 py-4 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-semibold mb-1">Personality</label>
              <p className="text-[11px] text-muted-foreground mb-2">
                How they sound. Warm? Direct? Sarcastic? A couple of sentences.
              </p>
              <textarea
                value={sections.personality}
                onChange={(e) => updateSection("personality", e.target.value)}
                rows={5}
                placeholder="Warm, concise, product-aware. Uses plain English over jargon."
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>

            <div>
              <label className="block text-sm font-semibold mb-1">Approach</label>
              <p className="text-[11px] text-muted-foreground mb-2">
                How they work. What do they do first, what do they escalate, what's their process?
              </p>
              <textarea
                value={sections.approach}
                onChange={(e) => updateSection("approach", e.target.value)}
                rows={5}
                placeholder="Answers from the knowledge base first. If unsure, asks for a human handoff rather than guessing."
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
          </div>

          <div>
            <label className="block text-sm font-semibold mb-1">Role</label>
            <p className="text-[11px] text-muted-foreground mb-2">
              Their actual job. What tasks they own, what they don't touch.
            </p>
            <textarea
              value={sections.role}
              onChange={(e) => updateSection("role", e.target.value)}
              rows={5}
              placeholder="Handles tier-1 support tickets. Escalates billing and anything account-level to a human operator."
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
        </div>
      </div>

      {/* Commit happens via chat ("create this" / "let's do it") --
          the LLM reads the live form state from the forge session rider
          and calls agent.forge.commit on intent. No form-side button. */}
    </>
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
  onStartBlank: () => void;
}

function ForgeGallery({
  templates,
  templatesLoading,
  filter,
  onClearFilter,
  onSelectTemplate,
  onStartBlank,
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

      {rows.map((row) => (
        <GalleryRow
          key={row.category}
          category={row.category}
          tiles={row.tiles}
          showCreateNew={row.category === "Popular"}
          onSelectTemplate={onSelectTemplate}
          onStartBlank={onStartBlank}
        />
      ))}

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
  showCreateNew: boolean;
  onSelectTemplate: (id: string) => void;
  onStartBlank: () => void;
}

function GalleryRow({
  category,
  tiles,
  showCreateNew,
  onSelectTemplate,
  onStartBlank,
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
  }, [updateScrollAffordances, tiles.length, showCreateNew]);

  const scrollByTiles = useCallback((direction: 1 | -1) => {
    const el = scrollerRef.current;
    if (!el) return;
    // A tile is 448px wide + 16px gap -- scroll 2 tiles at a time.
    el.scrollBy({ left: direction * (448 + 16) * 2, behavior: "smooth" });
  }, []);

  return (
    <div className="py-5">
      <div className="px-5 pb-2 flex items-baseline gap-2">
        <h3 className={`text-sm font-semibold tracking-tight flex items-center gap-1.5 ${category === "Public-facing" ? "text-amber-600 dark:text-amber-400" : ""}`}>
          {category === "Public-facing" && <Shield className="w-3.5 h-3.5 self-center" />}
          {category}
        </h3>
        <span className="text-[11px] text-muted-foreground">
          {tiles.length + (showCreateNew ? 1 : 0)} {tiles.length + (showCreateNew ? 1 : 0) === 1 ? "tile" : "tiles"}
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
        {showCreateNew && (
          <button
            onClick={onStartBlank}
            className="shrink-0 w-[28rem] h-36 rounded-xl border-2 border-dashed border-border bg-muted/20 hover:border-primary hover:bg-primary/5 transition-colors flex items-stretch overflow-hidden text-left text-muted-foreground hover:text-primary"
          >
            <div className="w-36 h-36 bg-background/70 flex items-center justify-center shrink-0">
              <Plus className="w-8 h-8" />
            </div>
            <div className="flex-1 min-w-0 px-3 py-2 flex flex-col justify-center">
              <div className="text-sm font-semibold">Create new</div>
              <div className="text-xs opacity-80">Start blank</div>
              <div className="text-[11px] opacity-60 mt-0.5">
                No template -- design from scratch.
              </div>
            </div>
          </button>
        )}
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
          <span className="absolute bottom-0.5 left-0.5 p-1 rounded-md bg-amber-100/90 dark:bg-amber-900/60 text-amber-700 dark:text-amber-300 shadow-sm" title="Customer-facing">
            <Shield className="w-4 h-4" />
          </span>
        )}
      </div>
      <div className="flex-1 min-w-0 px-3 py-2.5 flex flex-col justify-center">
        <div className={`text-base font-semibold truncate ${template.sandbox ? "text-amber-600 dark:text-amber-400" : ""}`}>{template.name || template.title}</div>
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
  /** Called when the operator clicks "Forge this" -- commits the agent
   *  directly from this template (no editable intermediate card). */
  onForgeThis: () => void;
  /** True while the commit RPC is in flight. */
  forging: boolean;
}

function ForgePreview({ templateId, fetchTemplate, onBack, onPublishSummary, onForgeThis, forging }: ForgePreviewProps) {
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

  if (loading && !template) {
    return <ForgePreviewSkeleton />;
  }
  if (!template) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
        <span>Couldn't load that template.</span>
        <button onClick={onBack} className="text-primary hover:underline">
          Back to gallery
        </button>
      </div>
    );
  }

  const sections = template.roleSections ?? {};
  const order = template.sectionOrder ?? Object.keys(sections);
  const visibleSections = order.filter((k) => k !== "_preamble" && sections[k]?.trim());

  const hasNarrative = visibleSections.length > 0 || (template.strengths && template.strengths.trim() && template.strengths.trim() !== template.description.trim());
  const hasStructured =
    (template.capabilities && template.capabilities.length > 0) ||
    (template.antiPatterns && template.antiPatterns.length > 0) ||
    (template.knowledge && template.knowledge.length > 0) ||
    (template.tools && template.tools.length > 0) ||
    (template.sandbox && template.channel);

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex-1 overflow-y-auto">
        {/* Header band: avatar + name/title + sandbox pill */}
        <div className="px-5 pt-5 pb-3 flex items-start gap-4">
          <div className="w-24 h-24 rounded-2xl overflow-hidden border-2 border-border bg-muted/30 flex items-center justify-center shrink-0">
            {template.avatarDataUrl ? (
              <img src={template.avatarDataUrl} alt="" className="w-full h-full object-cover" />
            ) : (
              <span className="text-5xl">{template.emoji || "\u{1F916}"}</span>
            )}
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-xl font-semibold truncate">
              {template.name || template.title}
            </div>
            <div className="text-sm text-muted-foreground truncate">{template.title}</div>
            {template.sandbox && (
              <div className="mt-2 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-950/30 border border-amber-300/70 dark:border-amber-800 text-[11px] text-amber-900 dark:text-amber-200">
                <Shield className="w-3 h-3" />
                Customer-facing
              </div>
            )}
            {template.description && (
              <p className="mt-2 text-sm text-foreground/80 leading-snug">{template.description}</p>
            )}
          </div>
        </div>

        {/* Skills -- one packed section. Core tiles get a wider basis so they
            dominate visually; Available tiles get a narrower basis and muted
            styling. Flex-wrap lets them fill horizontal space without a
            fixed column split. */}
        {(template.skills?.forceLoaded?.length || template.skills?.hinted?.length) && (
          <section className="px-5 py-4 border-t border-border">
            <div className="flex items-baseline justify-between mb-3 gap-3 flex-wrap">
              <h4 className="text-[11px] uppercase tracking-wider text-muted-foreground">Skills</h4>
              <div className="text-[10px] text-muted-foreground flex items-center gap-3">
                {(template.skills?.forceLoaded?.length ?? 0) > 0 && (
                  <span className="inline-flex items-center gap-1">
                    <span className="inline-block w-2 h-2 rounded-sm bg-primary/70" />
                    Core · always ({template.skills!.forceLoaded!.length})
                  </span>
                )}
                {(template.skills?.hinted?.length ?? 0) > 0 && (
                  <span className="inline-flex items-center gap-1">
                    <span className="inline-block w-2 h-2 rounded-sm bg-muted-foreground/30" />
                    Available · on demand ({template.skills!.hinted!.length})
                  </span>
                )}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {template.skills?.forceLoaded?.map((slug) => {
                const m = template.skills?.meta?.[slug];
                return (
                  <div
                    key={`core-${slug}`}
                    className="flex items-start gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 flex-[2_2_320px] min-w-[280px]"
                  >
                    <Check className="w-4 h-4 mt-0.5 flex-shrink-0 text-primary" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline flex-wrap gap-x-2 gap-y-0.5">
                        {m?.emoji && <span className="text-base">{m.emoji}</span>}
                        <span className="text-[13px] font-semibold">{m?.name ?? slug}</span>
                        <span className="text-[10px] font-mono text-muted-foreground/70">{slug}</span>
                      </div>
                      {m?.description && (
                        <div className="text-xs text-foreground/80 mt-1 leading-snug">{m.description}</div>
                      )}
                    </div>
                  </div>
                );
              })}
              {template.skills?.hinted?.map((slug) => {
                const m = template.skills?.meta?.[slug];
                return (
                  <div
                    key={`avail-${slug}`}
                    className="flex items-start gap-2 rounded-md border border-border bg-accent/30 px-2.5 py-1.5 flex-[1_1_240px] min-w-[220px]"
                  >
                    <span className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-muted-foreground/50 text-center text-xs leading-none">+</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline flex-wrap gap-x-2 gap-y-0.5">
                        {m?.emoji && <span className="text-sm">{m.emoji}</span>}
                        <span className="text-[12px] font-medium">{m?.name ?? slug}</span>
                      </div>
                      {m?.description && (
                        <div className="text-[11px] text-foreground/70 mt-0.5 leading-snug">{m.description}</div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Two-column grid: narrative left, structured right. Collapses on
            narrow widths. Each section is a compact card, not a full-width
            band, so the wide preview pane actually uses its horizontal real
            estate. */}
        {(hasNarrative || hasStructured) && (
          <div className="px-5 pb-4 pt-2 border-t border-border grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* LEFT COLUMN: narrative */}
            <div className="space-y-3">
              {visibleSections.map((key) => (
                <section key={key} className="rounded-lg border border-border bg-card/50 p-3">
                  <h4 className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1.5">{key}</h4>
                  <div className="text-[13px] leading-relaxed prose prose-sm dark:prose-invert max-w-none prose-p:my-1.5 prose-ul:my-1.5 prose-ol:my-1.5 prose-li:my-0.5 prose-headings:mt-2 prose-headings:mb-1">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{sections[key].trim()}</ReactMarkdown>
                  </div>
                </section>
              ))}

              {template.strengths && template.strengths.trim() && template.strengths.trim() !== template.description.trim() && (
                <section className="rounded-lg border border-border bg-card/50 p-3">
                  <h4 className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1.5">Strengths</h4>
                  <div className="text-[13px] leading-relaxed prose prose-sm dark:prose-invert max-w-none prose-p:my-1.5 prose-ul:my-1.5 prose-ol:my-1.5 prose-li:my-0.5">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{template.strengths.trim()}</ReactMarkdown>
                  </div>
                </section>
              )}
            </div>

            {/* RIGHT COLUMN: structured */}
            <div className="space-y-3">
              {template.capabilities && template.capabilities.length > 0 && (
                <section className="rounded-lg border border-border bg-card/50 p-3">
                  <h4 className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1.5">Capabilities</h4>
                  <ul className="text-[13px] space-y-1 list-disc pl-4">
                    {template.capabilities.map((c, i) => (
                      <li key={i} className="leading-snug">{c}</li>
                    ))}
                  </ul>
                </section>
              )}

              {template.antiPatterns && template.antiPatterns.length > 0 && (
                <section className="rounded-lg border border-border bg-card/50 p-3">
                  <h4 className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1.5">Won't do</h4>
                  <ul className="text-[13px] space-y-1 list-disc pl-4 text-muted-foreground">
                    {template.antiPatterns.map((a, i) => (
                      <li key={i} className="leading-snug">{a}</li>
                    ))}
                  </ul>
                </section>
              )}

              {template.knowledge && template.knowledge.length > 0 && (
                <section className="rounded-lg border border-border bg-card/50 p-3">
                  <h4 className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1.5">Knowledge</h4>
                  <div className="flex flex-wrap gap-1.5">
                    {template.knowledge.map((f) => (
                      <span key={f.path} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/30 text-[11px] font-mono border border-amber-200 dark:border-amber-800/50">
                        {f.path.replace(/^KNOWLEDGE\//, "")}
                      </span>
                    ))}
                  </div>
                </section>
              )}

              {template.tools && template.tools.length > 0 && (
                <section className="rounded-lg border border-border bg-card/50 p-3">
                  <h4 className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1.5">Pending tools</h4>
                  <p className="text-xs text-muted-foreground">
                    {template.tools.length} dynamic tool{template.tools.length === 1 ? "" : "s"} bundled. Not auto-installed -- main walks you through review.
                  </p>
                </section>
              )}

              {template.sandbox && template.channel && (
                <section className="rounded-lg border border-border bg-card/50 p-3">
                  <h4 className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1.5">Channel</h4>
                  <span className="text-xs font-mono">{template.channel}</span>
                </section>
              )}
            </div>
          </div>
        )}

        {/* Credit / licence / source. */}
        {(template.credit || template.sourceUrl || template.sourceProject) && (
          <section className="px-5 py-3 border-t border-border text-[11px] text-muted-foreground space-y-0.5">
            {template.credit && <div>Credit: {template.credit}</div>}
            {template.sourceProject && <div>Source: <span className="font-mono">{template.sourceProject}</span></div>}
            {template.sourceUrl && (
              <div>
                <a href={template.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline break-all">
                  {template.sourceUrl}
                </a>
              </div>
            )}
          </section>
        )}
      </div>

      {/* Forge this -- commits the agent directly from this template. No
          intermediate editable card; any final clarifying questions happen
          in chat with main before the click. */}
      <div className="border-t border-border bg-card px-4 py-3">
        <button
          onClick={onForgeThis}
          disabled={forging}
          className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-all shadow-md shadow-primary/20 ring-1 ring-primary/30 disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {forging ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Forging...
            </>
          ) : (
            <>
              <Hammer className="w-4 h-4" />
              Forge this
            </>
          )}
        </button>
        <p className="mt-2 text-[11px] text-muted-foreground text-center">
          Creates {template.name || template.title} immediately. You can tweak anything on the agent's page after.
        </p>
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
                className="shrink-0 w-80 h-24 rounded-xl border border-border bg-card flex items-stretch overflow-hidden"
              >
                <div className="w-24 h-24 shrink-0 bg-muted animate-pulse" />
                <div className="flex-1 min-w-0 px-3 py-2 flex flex-col justify-center gap-1.5">
                  <div className="h-3.5 w-24 rounded bg-muted animate-pulse" />
                  <div className="h-3 w-16 rounded bg-muted/60 animate-pulse" />
                  <div className="h-2.5 w-full rounded bg-muted/50 animate-pulse" />
                  <div className="h-2.5 w-2/3 rounded bg-muted/50 animate-pulse" />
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
 *  2-column grid of section cards) so the jump is minimal when the
 *  template arrives. */
function ForgePreviewSkeleton() {
  return (
    <div className="flex-1 flex flex-col min-h-0" aria-busy="true" aria-label="Loading template">
      <div className="flex-1 overflow-y-auto">
        <div className="px-5 pt-5 pb-3 flex items-start gap-4">
          <div className="w-24 h-24 rounded-2xl bg-muted animate-pulse shrink-0" />
          <div className="flex-1 min-w-0 space-y-2 pt-1">
            <div className="h-5 w-40 rounded bg-muted animate-pulse" />
            <div className="h-3.5 w-28 rounded bg-muted/60 animate-pulse" />
            <div className="h-3 w-full rounded bg-muted/50 animate-pulse" />
            <div className="h-3 w-5/6 rounded bg-muted/50 animate-pulse" />
          </div>
        </div>
        <div className="px-5 py-4 border-t border-border space-y-2">
          <div className="h-2.5 w-16 rounded bg-muted animate-pulse" />
          <div className="flex flex-wrap gap-2">
            <div className="h-14 rounded-md bg-muted/40 animate-pulse flex-[2_2_320px] min-w-[280px]" />
            <div className="h-14 rounded-md bg-muted/40 animate-pulse flex-[2_2_320px] min-w-[280px]" />
            <div className="h-12 rounded-md bg-muted/30 animate-pulse flex-[1_1_240px] min-w-[220px]" />
            <div className="h-12 rounded-md bg-muted/30 animate-pulse flex-[1_1_240px] min-w-[220px]" />
            <div className="h-12 rounded-md bg-muted/30 animate-pulse flex-[1_1_240px] min-w-[220px]" />
          </div>
        </div>
        <div className="px-5 pb-4 pt-2 border-t border-border grid grid-cols-1 md:grid-cols-2 gap-4">
          {[0, 1].map((col) => (
            <div key={col} className="space-y-3">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="rounded-lg border border-border bg-card/50 p-3 space-y-2"
                >
                  <div className="h-2.5 w-16 rounded bg-muted animate-pulse" />
                  <div className="h-3 w-full rounded bg-muted/60 animate-pulse" />
                  <div className="h-3 w-11/12 rounded bg-muted/60 animate-pulse" />
                  <div className="h-3 w-3/4 rounded bg-muted/60 animate-pulse" />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
