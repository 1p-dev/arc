/**
 * Shared building blocks for the Forge template preview.
 *
 * Extracted from ForgePane so the orbit preview (ForgeOrbitPreview) and the
 * pane's own gallery/state code can share the template types, the per-section
 * colour themes, the markdown/skill formatting helpers, and -- crucially --
 * `buildOrbitPanels`, the single source of truth that turns a TemplateFull into
 * the list of detail panels. Both the desktop orbit and the mobile stacked
 * fallback render from that same list, so the two never drift.
 */

import type { ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Star } from "lucide-react";

// ---------------------------------------------------------------------------
// Template shapes (mirror plugin/src/template-registry.ts summary + full)
// ---------------------------------------------------------------------------

export interface TemplateSummary {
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
  /** Lowercased content haystack (skills, capabilities, role text, knowledge...)
   *  built server-side so the gallery search can match on content, not just
   *  name/description. May be absent on older payloads. */
  searchText?: string;
}

export interface TemplateFull extends TemplateSummary {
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

// ---------------------------------------------------------------------------
// Per-section colour themes
// ---------------------------------------------------------------------------

export type PreviewCardTheme = {
  shell: string;
  header: string;
  badge: string;
  marker: string;
};

export const PREVIEW_CARD_THEMES: Record<string, PreviewCardTheme> = {
  default: {
    shell: "border-border/80 bg-card",
    header: "border-b border-border/70 bg-secondary/70 text-foreground",
    badge: "bg-background/80 text-muted-foreground ring-1 ring-border/70",
    marker: "bg-secondary text-foreground",
  },
  forcedSkills: {
    shell: "border-rose-300/70 bg-rose-50 dark:border-rose-900/70 dark:bg-rose-950",
    header: "border-b border-rose-300/70 bg-rose-200/80 text-rose-950 dark:border-rose-800 dark:bg-rose-900/80 dark:text-rose-50",
    badge: "bg-rose-950/10 text-rose-900 ring-1 ring-rose-400/40 dark:bg-white/10 dark:text-rose-50 dark:ring-rose-500/40",
    marker: "bg-rose-200 text-rose-900 dark:bg-rose-900 dark:text-rose-100",
  },
  availableSkills: {
    shell: "border-amber-300/70 bg-amber-50 dark:border-amber-900/70 dark:bg-amber-950",
    header: "border-b border-amber-300/70 bg-amber-200/80 text-amber-950 dark:border-amber-800 dark:bg-amber-900/75 dark:text-amber-50",
    badge: "bg-amber-950/10 text-amber-900 ring-1 ring-amber-400/40 dark:bg-white/10 dark:text-amber-50 dark:ring-amber-500/40",
    marker: "bg-amber-200 text-amber-900 dark:bg-amber-900 dark:text-amber-100",
  },
  personality: {
    shell: "border-emerald-300/70 bg-emerald-50 dark:border-emerald-900/70 dark:bg-emerald-950",
    header: "border-b border-emerald-300/70 bg-emerald-200/80 text-emerald-950 dark:border-emerald-800 dark:bg-emerald-900/80 dark:text-emerald-50",
    badge: "bg-emerald-950/10 text-emerald-900 ring-1 ring-emerald-400/40 dark:bg-white/10 dark:text-emerald-50 dark:ring-emerald-500/40",
    marker: "bg-emerald-200 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100",
  },
  approach: {
    shell: "border-sky-300/70 bg-sky-50 dark:border-sky-900/70 dark:bg-sky-950",
    header: "border-b border-sky-300/70 bg-sky-200/80 text-sky-950 dark:border-sky-800 dark:bg-sky-900/80 dark:text-sky-50",
    badge: "bg-sky-950/10 text-sky-900 ring-1 ring-sky-400/40 dark:bg-white/10 dark:text-sky-50 dark:ring-sky-500/40",
    marker: "bg-sky-200 text-sky-900 dark:bg-sky-900 dark:text-sky-100",
  },
  strengths: {
    shell: "border-teal-300/70 bg-teal-50 dark:border-teal-900/70 dark:bg-teal-950",
    header: "border-b border-teal-300/70 bg-teal-200/80 text-teal-950 dark:border-teal-800 dark:bg-teal-900/80 dark:text-teal-50",
    badge: "bg-teal-950/10 text-teal-900 ring-1 ring-teal-400/40 dark:bg-white/10 dark:text-teal-50 dark:ring-teal-500/40",
    marker: "bg-teal-200 text-teal-900 dark:bg-teal-900 dark:text-teal-100",
  },
  capabilities: {
    shell: "border-blue-300/70 bg-blue-50 dark:border-blue-900/70 dark:bg-blue-950",
    header: "border-b border-blue-300/70 bg-blue-200/80 text-blue-950 dark:border-blue-800 dark:bg-blue-900/80 dark:text-blue-50",
    badge: "bg-blue-950/10 text-blue-900 ring-1 ring-blue-400/40 dark:bg-white/10 dark:text-blue-50 dark:ring-blue-500/40",
    marker: "bg-blue-200 text-blue-900 dark:bg-blue-900 dark:text-blue-100",
  },
  antiPatterns: {
    shell: "border-orange-300/70 bg-orange-50 dark:border-orange-900/70 dark:bg-orange-950",
    header: "border-b border-orange-300/70 bg-orange-200/80 text-orange-950 dark:border-orange-800 dark:bg-orange-900/80 dark:text-orange-50",
    badge: "bg-orange-950/10 text-orange-900 ring-1 ring-orange-400/40 dark:bg-white/10 dark:text-orange-50 dark:ring-orange-500/40",
    marker: "bg-orange-200 text-orange-900 dark:bg-orange-900 dark:text-orange-100",
  },
  knowledge: {
    shell: "border-violet-300/70 bg-violet-50 dark:border-violet-900/70 dark:bg-violet-950",
    header: "border-b border-violet-300/70 bg-violet-200/80 text-violet-950 dark:border-violet-800 dark:bg-violet-900/80 dark:text-violet-50",
    badge: "bg-violet-950/10 text-violet-900 ring-1 ring-violet-400/40 dark:bg-white/10 dark:text-violet-50 dark:ring-violet-500/40",
    marker: "bg-violet-200 text-violet-900 dark:bg-violet-900 dark:text-violet-100",
  },
  tools: {
    shell: "border-indigo-300/70 bg-indigo-50 dark:border-indigo-900/70 dark:bg-indigo-950",
    header: "border-b border-indigo-300/70 bg-indigo-200/80 text-indigo-950 dark:border-indigo-800 dark:bg-indigo-900/80 dark:text-indigo-50",
    badge: "bg-indigo-950/10 text-indigo-900 ring-1 ring-indigo-400/40 dark:bg-white/10 dark:text-indigo-50 dark:ring-indigo-500/40",
    marker: "bg-indigo-200 text-indigo-900 dark:bg-indigo-900 dark:text-indigo-100",
  },
  channel: {
    shell: "border-cyan-300/70 bg-cyan-50 dark:border-cyan-900/70 dark:bg-cyan-950",
    header: "border-b border-cyan-300/70 bg-cyan-200/80 text-cyan-950 dark:border-cyan-800 dark:bg-cyan-900/80 dark:text-cyan-50",
    badge: "bg-cyan-950/10 text-cyan-900 ring-1 ring-cyan-400/40 dark:bg-white/10 dark:text-cyan-50 dark:ring-cyan-500/40",
    marker: "bg-cyan-200 text-cyan-900 dark:bg-cyan-900 dark:text-cyan-100",
  },
  source: {
    shell: "border-stone-300/70 bg-stone-50 dark:border-stone-800 dark:bg-stone-950",
    header: "border-b border-stone-300/70 bg-stone-200/80 text-stone-950 dark:border-stone-700 dark:bg-stone-900/80 dark:text-stone-50",
    badge: "bg-stone-950/10 text-stone-900 ring-1 ring-stone-400/40 dark:bg-white/10 dark:text-stone-50 dark:ring-stone-500/40",
    marker: "bg-stone-200 text-stone-900 dark:bg-stone-900 dark:text-stone-100",
  },
};

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export function titleCaseSection(sectionKey: string): string {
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

export function formatSkillTitle(slug: string, explicitName?: string): string {
  const trimmedName = explicitName?.trim();
  const source = trimmedName && !looksLikeSkillSlug(trimmedName) ? trimmedName : slug;
  return source
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(formatSkillToken)
    .join(" ");
}

export function previewThemeForSection(sectionKey: string): PreviewCardTheme {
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

export function MarkdownCardBody({ content }: { content: string }) {
  return (
    <div className="prose prose-sm prose-neutral dark:prose-invert max-w-none text-sm leading-6 prose-headings:mt-0 prose-headings:mb-2 prose-headings:text-sm prose-headings:font-semibold prose-headings:leading-6 prose-p:my-2 prose-p:text-sm prose-p:leading-6 prose-ul:my-2 prose-ol:my-2 prose-li:my-1 prose-li:text-sm prose-li:leading-6 prose-blockquote:border-l-border prose-blockquote:text-muted-foreground prose-strong:text-foreground">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Orbit panel model -- one entry per detail section a template exposes.
// Same-type repeats (skills, knowledge) are clustered into a single panel with
// a `count`; distinct role sections stay separate. `teaser` is the small
// orbiting-chip body; `body` is the full expanded / stacked body.
// ---------------------------------------------------------------------------

export interface OrbitPanel {
  id: string;
  title: string;
  theme: PreviewCardTheme;
  icon?: ReactNode;
  /** >1 when the panel clusters several same-type items. */
  count?: number;
  teaser: ReactNode;
  body: ReactNode;
}

function stripKnowledgePrefix(path: string): string {
  return path.replace(/^KNOWLEDGE\//, "");
}

function TextTeaser({ text }: { text: string }) {
  return <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">{text}</p>;
}

function SkillTeaser({
  slugs,
  meta,
}: {
  slugs: string[];
  meta?: Record<string, { name?: string; description?: string; emoji?: string }>;
}) {
  const first = formatSkillTitle(slugs[0], meta?.[slugs[0]]?.name);
  return (
    <p className="line-clamp-2 text-[11px] leading-snug text-foreground/80">
      <span className="font-medium">{first}</span>
      {slugs.length > 1 ? <span className="text-muted-foreground"> +{slugs.length - 1} more</span> : null}
    </p>
  );
}

function SkillRows({
  slugs,
  meta,
}: {
  slugs: string[];
  meta?: Record<string, { name?: string; description?: string; emoji?: string }>;
}) {
  return (
    <div className="space-y-2.5">
      {slugs.map((slug) => {
        const m = meta?.[slug];
        return (
          <div key={slug} className="min-w-0 space-y-0.5 text-sm leading-6">
            <div className="break-words font-semibold text-foreground">{formatSkillTitle(slug, m?.name)}</div>
            {m?.description ? <p className="text-foreground/80">{m.description}</p> : null}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Turn a full template into the ordered list of orbit panels. Order mirrors the
 * legacy masonry (skills, role sections, strengths, capabilities, won't-do,
 * knowledge, tools, channel, source); every panel is gated on real data so a
 * sparse template simply orbits fewer satellites.
 */
export function buildOrbitPanels(t: TemplateFull): OrbitPanel[] {
  const panels: OrbitPanel[] = [];

  // Primary (force-loaded) skills -- clustered into one panel.
  const forced = t.skills?.forceLoaded ?? [];
  if (forced.length) {
    panels.push({
      id: "primary-skills",
      title: forced.length > 1 ? "Primary skills" : "Primary skill",
      theme: PREVIEW_CARD_THEMES.forcedSkills,
      icon: <Star className="h-3 w-3 fill-current text-rose-700 dark:text-rose-200" />,
      count: forced.length,
      teaser: <SkillTeaser slugs={forced} meta={t.skills?.meta} />,
      body: <SkillRows slugs={forced} meta={t.skills?.meta} />,
    });
  }

  // Hinted (available) skills -- clustered into one panel.
  const hinted = t.skills?.hinted ?? [];
  if (hinted.length) {
    panels.push({
      id: "skills",
      title: hinted.length > 1 ? "Skills" : "Skill",
      theme: PREVIEW_CARD_THEMES.availableSkills,
      count: hinted.length,
      teaser: <SkillTeaser slugs={hinted} meta={t.skills?.meta} />,
      body: <SkillRows slugs={hinted} meta={t.skills?.meta} />,
    });
  }

  // Role sections -- each distinct section is its own satellite.
  const sections = t.roleSections ?? {};
  const order = t.sectionOrder ?? Object.keys(sections);
  for (const key of order) {
    if (key === "_preamble") continue;
    const content = sections[key]?.trim();
    if (!content) continue;
    panels.push({
      id: `section-${key}`,
      title: titleCaseSection(key),
      theme: previewThemeForSection(key),
      teaser: <TextTeaser text={content} />,
      body: <MarkdownCardBody content={content} />,
    });
  }

  // Strengths -- only when present and distinct from the description.
  const strengths = t.strengths?.trim();
  if (strengths && strengths !== t.description.trim()) {
    panels.push({
      id: "strengths",
      title: "Strengths",
      theme: PREVIEW_CARD_THEMES.strengths,
      teaser: <TextTeaser text={strengths} />,
      body: <MarkdownCardBody content={strengths} />,
    });
  }

  // Capabilities.
  if (t.capabilities?.length) {
    const caps = t.capabilities;
    panels.push({
      id: "capabilities",
      title: "Capabilities",
      theme: PREVIEW_CARD_THEMES.capabilities,
      count: caps.length,
      teaser: <TextTeaser text={caps.slice(0, 2).join(" · ")} />,
      body: (
        <ul className="space-y-1.5 pl-5 text-sm leading-6 marker:text-blue-600 dark:marker:text-blue-300">
          {caps.map((capability, index) => (
            <li key={index}>{capability}</li>
          ))}
        </ul>
      ),
    });
  }

  // Anti-patterns / "Won't do".
  if (t.antiPatterns?.length) {
    const ap = t.antiPatterns;
    panels.push({
      id: "anti-patterns",
      title: "Won't do",
      theme: PREVIEW_CARD_THEMES.antiPatterns,
      count: ap.length,
      teaser: <TextTeaser text={ap.slice(0, 2).join(" · ")} />,
      body: (
        <ul className="space-y-1.5 pl-5 text-sm leading-6 text-foreground/85 marker:text-[hsl(var(--status-warn))] dark:marker:text-[hsl(var(--status-warn))]">
          {ap.map((pattern, index) => (
            <li key={index}>{pattern}</li>
          ))}
        </ul>
      ),
    });
  }

  // Knowledge -- clustered into one panel.
  const knowledge = t.knowledge ?? [];
  if (knowledge.length) {
    panels.push({
      id: "knowledge",
      title: "Knowledge",
      theme: PREVIEW_CARD_THEMES.knowledge,
      count: knowledge.length,
      teaser: (
        <TextTeaser
          text={knowledge.length === 1 ? stripKnowledgePrefix(knowledge[0].path) : `${knowledge.length} files`}
        />
      ),
      body: (
        <div className="space-y-3">
          {knowledge.map((file) => (
            <div key={file.path} className="space-y-1 text-sm leading-6">
              <div className="font-semibold text-foreground">{stripKnowledgePrefix(file.path)}</div>
              {file.content.trim() ? (
                <p className="line-clamp-4 text-muted-foreground">{file.content.trim()}</p>
              ) : null}
            </div>
          ))}
        </div>
      ),
    });
  }

  // Pending tools.
  if (t.tools?.length) {
    const n = t.tools.length;
    panels.push({
      id: "tools",
      title: "Pending tools",
      theme: PREVIEW_CARD_THEMES.tools,
      count: n,
      teaser: <TextTeaser text={`${n} dynamic tool${n === 1 ? "" : "s"}`} />,
      body: (
        <p className="text-sm leading-6 text-foreground/85">
          {n} dynamic tool{n === 1 ? "" : "s"} bundled. These are not auto-installed. Main walks you through review before anything lands.
        </p>
      ),
    });
  }

  // Channel (sandbox agents only).
  if (t.sandbox && t.channel) {
    const channel = t.channel;
    panels.push({
      id: "channel",
      title: "Channel",
      theme: PREVIEW_CARD_THEMES.channel,
      teaser: <span className="font-mono text-[11px] text-foreground/80">{channel}</span>,
      body: (
        <div className="inline-flex rounded-xl border border-cyan-200/70 bg-white/65 px-3 py-2 text-sm font-mono dark:border-cyan-900/70 dark:bg-black/10">
          {channel}
        </div>
      ),
    });
  }

  // Source / attribution.
  if (t.credit || t.sourceProject || t.sourceUrl) {
    panels.push({
      id: "source",
      title: "Source",
      theme: PREVIEW_CARD_THEMES.source,
      teaser: <TextTeaser text={t.credit || t.sourceProject || "Attribution"} />,
      body: (
        <div className="space-y-1.5 text-sm leading-6">
          {t.credit ? (
            <div>
              <span className="font-semibold text-foreground">Credit:</span> {t.credit}
            </div>
          ) : null}
          {t.sourceProject ? (
            <div>
              <span className="font-semibold text-foreground">Project:</span>{" "}
              <span className="font-mono">{t.sourceProject}</span>
            </div>
          ) : null}
          {t.sourceUrl ? (
            <div>
              <span className="font-semibold text-foreground">URL:</span>{" "}
              <a
                href={t.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="break-all text-primary hover:underline"
              >
                {t.sourceUrl}
              </a>
            </div>
          ) : null}
        </div>
      ),
    });
  }

  return panels;
}
