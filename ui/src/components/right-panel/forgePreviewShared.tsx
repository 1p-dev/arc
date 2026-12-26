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
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import {
  Ban,
  BookOpen,
  Check,
  Compass,
  FileText,
  ListChecks,
  Link2,
  Radio,
  ShieldAlert,
  Smile,
  Sparkles,
  Star,
  TrendingUp,
  UserRound,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";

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

// Panels are white cards distinguished by a coloured left accent border + a
// coloured type icon (matching the flow-panel accent language). `border` is the
// left-border colour (the 4px width is applied at the call site), `icon` is the
// icon/accent text colour, `soft` is the icon chip's soft background.
export type PreviewCardTheme = {
  border: string;
  icon: string;
  soft: string;
};

// One neutral accent for every section: the title and the icon name the
// section, so its edge, icon and fill take no colour of their own
// (private-repo/1p/plans/ui-shell/ ruling 7). The keys stay so each section keeps a theme
// to hang a meaningful colour on later.
const NEUTRAL_PREVIEW_CARD_THEME: PreviewCardTheme = {
  border: "border-l-border",
  icon: "text-muted-foreground",
  soft: "bg-muted",
};

export const PREVIEW_CARD_THEMES: Record<string, PreviewCardTheme> = {
  default: NEUTRAL_PREVIEW_CARD_THEME,
  forcedSkills: NEUTRAL_PREVIEW_CARD_THEME,
  availableSkills: NEUTRAL_PREVIEW_CARD_THEME,
  personality: NEUTRAL_PREVIEW_CARD_THEME,
  approach: NEUTRAL_PREVIEW_CARD_THEME,
  strengths: NEUTRAL_PREVIEW_CARD_THEME,
  capabilities: NEUTRAL_PREVIEW_CARD_THEME,
  antiPatterns: NEUTRAL_PREVIEW_CARD_THEME,
  knowledge: NEUTRAL_PREVIEW_CARD_THEME,
  tools: NEUTRAL_PREVIEW_CARD_THEME,
  channel: NEUTRAL_PREVIEW_CARD_THEME,
  source: NEUTRAL_PREVIEW_CARD_THEME,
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

/** The large type icon for a role section, matched to its theme. */
export function sectionIcon(sectionKey: string): LucideIcon {
  const l = sectionKey.replace(/^_+/, "").toLowerCase();
  if (l === "personality") return Smile;
  if (l === "approach") return Compass;
  if (l === "strengths") return TrendingUp;
  if (l === "capabilities") return ListChecks;
  if (l === "knowledge") return BookOpen;
  if (l === "guardrails" || l.includes("anti") || l.includes("wont") || l === "won't_do") return ShieldAlert;
  if (l === "role") return UserRound;
  return FileText;
}

export function MarkdownCardBody({ content }: { content: string }) {
  return (
    <div className="prose prose-sm prose-neutral dark:prose-invert max-w-none text-sm leading-6 prose-headings:mt-0 prose-headings:mb-2 prose-headings:text-sm prose-headings:font-semibold prose-headings:leading-6 prose-p:my-2 prose-p:text-sm prose-p:leading-6 prose-ul:my-2 prose-ol:my-2 prose-li:my-1 prose-li:text-sm prose-li:leading-6 prose-blockquote:border-l-border prose-blockquote:text-muted-foreground prose-strong:text-foreground">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>{content}</ReactMarkdown>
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
  /** Large type icon -- a component, rendered at the call site's size + colour. */
  Icon: LucideIcon;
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

/** A stronger list than a bare bullet: an accent icon per row, and (when
 *  `splitLead`) a bold lead + muted detail split on the ` — ` many capability
 *  lines already use, giving a title/description feel without structured data. */
function AccentBulletList({
  items,
  Icon,
  tone,
  splitLead = false,
}: {
  items: string[];
  Icon: LucideIcon;
  tone: string;
  splitLead?: boolean;
}) {
  return (
    <ul className="space-y-2.5">
      {items.map((item, index) => {
        let lead = item;
        let detail = "";
        if (splitLead) {
          // Split only on a spaced em/en dash -- compound hyphens (churn-risk,
          // build-vs-buy) have no surrounding spaces and stay intact.
          const parts = item.split(/\s+[—–]\s+/);
          if (parts.length > 1) {
            lead = parts[0];
            detail = parts.slice(1).join(" — ");
          }
        }
        return (
          <li key={index} className="flex gap-2.5">
            <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${tone}`} strokeWidth={2.5} />
            <div className="min-w-0 text-sm leading-6">
              <span className={splitLead ? "font-semibold text-foreground" : "text-foreground/85"}>{lead}</span>
              {detail ? <span className="text-muted-foreground"> — {detail}</span> : null}
            </div>
          </li>
        );
      })}
    </ul>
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
      Icon: Star,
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
      Icon: Sparkles,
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
      Icon: sectionIcon(key),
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
      Icon: TrendingUp,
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
      Icon: ListChecks,
      count: caps.length,
      teaser: <TextTeaser text={caps.slice(0, 2).join(" · ")} />,
      body: <AccentBulletList items={caps} Icon={Check} tone="text-muted-foreground" splitLead />,
    });
  }

  // Anti-patterns / "Won't do".
  if (t.antiPatterns?.length) {
    const ap = t.antiPatterns;
    panels.push({
      id: "anti-patterns",
      title: "Won't do",
      theme: PREVIEW_CARD_THEMES.antiPatterns,
      Icon: Ban,
      count: ap.length,
      teaser: <TextTeaser text={ap.slice(0, 2).join(" · ")} />,
      body: <AccentBulletList items={ap} Icon={X} tone="text-muted-foreground" />,
    });
  }

  // Knowledge -- clustered into one panel.
  const knowledge = t.knowledge ?? [];
  if (knowledge.length) {
    panels.push({
      id: "knowledge",
      title: "Knowledge",
      theme: PREVIEW_CARD_THEMES.knowledge,
      Icon: BookOpen,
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
      Icon: Wrench,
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
      Icon: Radio,
      teaser: <span className="font-mono text-[11px] text-foreground/80">{channel}</span>,
      body: (
        <div className="inline-flex rounded-xl border border-border bg-muted px-3 py-2 text-sm font-mono">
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
      Icon: Link2,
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
