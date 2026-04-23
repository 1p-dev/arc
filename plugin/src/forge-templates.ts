/**
 * Forge template search provider for context_search.
 *
 * Sources template data from `loadTemplates()` in template-registry.ts
 * (same loader the Forge page uses, cached after first call). Scores
 * queries by token containment across the full AgentTemplate: id, title,
 * name, description, domain, category, strengths, capabilities, skill
 * slugs, skill names, and skill descriptions.
 *
 * Coverage-weighted: full-token matches rank highest, partial matches
 * still appear at reduced score. A template only qualifies if at least
 * one token hits a primary field (title/name/id/description/domain).
 */

import {
  loadTemplates,
  type AgentTemplate,
} from "./template-registry.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ForgeTemplateSearchResult = {
  template: AgentTemplate;
  score: number;
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "the", "a", "an", "for", "of", "to", "in", "with", "and", "or",
]);

const DEFAULT_LIMIT = 8;

/** Common query synonyms. When a user searches "website", templates with
 *  "web", "landing-page", "frontend" should also match. Kept small and
 *  domain-specific -- this isn't a thesaurus, just bridging the most
 *  obvious gaps between operator language and pack vocabulary. */
export const SYNONYMS: Record<string, string[]> = {
  // Web / engineering
  website: ["web", "frontend", "landing-page", "landing page", "webdev"],
  web: ["website", "frontend", "webdev"],
  frontend: ["web", "website", "ui", "webdev"],
  backend: ["server", "api", "infrastructure"],
  api: ["backend", "server", "integration"],
  builder: ["build", "developer", "engineer", "creator"],
  build: ["builder", "developer", "create", "engineer"],
  coder: ["developer", "engineer", "programmer"],
  developer: ["engineer", "coder", "builder"],
  engineer: ["developer", "coder", "builder"],
  // Content / writing
  writer: ["writing", "copywriter", "content", "blog", "copy"],
  blog: ["writing", "content", "writer", "article"],
  content: ["writing", "copy", "blog", "editorial"],
  copywriter: ["writer", "copy", "content"],
  // Support / ops
  support: ["customer", "service", "helpdesk", "care"],
  customer: ["support", "service", "client"],
  // Sales / revenue
  sales: ["deal", "revenue", "crm", "closing", "prospecting"],
  deal: ["sales", "closing", "negotiation"],
  crm: ["sales", "pipeline", "deal"],
  // Design
  design: ["designer", "ui", "ux", "creative", "visual"],
  designer: ["design", "ui", "ux", "creative"],
  // Marketing
  marketing: ["campaign", "growth", "advertising", "promotion", "social"],
  advertising: ["marketing", "ads", "campaign", "paid-media"],
  social: ["social-media", "community", "engagement"],
  seo: ["search", "organic", "ranking"],
  email: ["newsletter", "campaign", "drip"],
  // Finance
  finance: ["financial", "accounting", "budget", "pricing", "revenue"],
  financial: ["finance", "accounting", "budget"],
  accounting: ["finance", "bookkeeping", "financial"],
  pricing: ["finance", "revenue", "monetisation"],
  // Legal
  legal: ["compliance", "contract", "regulatory", "policy"],
  compliance: ["legal", "regulatory", "governance", "audit"],
  contract: ["legal", "agreement", "negotiation"],
  // Strategy / product
  strategy: ["strategic", "planning", "roadmap"],
  product: ["product-management", "roadmap", "feature", "sprint"],
  project: ["project-management", "planning", "timeline", "coordination"],
  // Data / analytics
  data: ["analytics", "pipeline", "database", "warehouse"],
  analytics: ["data", "reporting", "dashboard", "metrics"],
  // HR / people
  hr: ["hiring", "onboarding", "recruitment", "people"],
  hiring: ["recruitment", "talent", "hr"],
  onboarding: ["hiring", "hr", "orientation"],
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function searchForgeTemplates(
  query: string,
  limit = DEFAULT_LIMIT,
): Promise<ForgeTemplateSearchResult[]> {
  let templates: AgentTemplate[];
  try {
    templates = await loadTemplates();
  } catch (err) {
    console.warn(`[forge-templates] loadTemplates threw: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
  if (templates.length === 0) {
    console.warn("[forge-templates] loadTemplates returned 0 templates");
    return [];
  }

  const tokens = tokenise(query);
  if (tokens.length === 0) return [];

  const scored: ForgeTemplateSearchResult[] = [];
  for (const t of templates) {
    const score = scoreTemplate(t, tokens);
    if (score > 0) scored.push({ template: t, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.template.id.localeCompare(b.template.id);
  });

  const results = scored.slice(0, Math.max(1, limit));
  console.log(`[forge-templates] query="${query}" tokens=${JSON.stringify(tokens)} templates=${templates.length} scored=${scored.length} returned=${results.length}`);
  return results;
}

// ---------------------------------------------------------------------------
// Scoring (exported for unit tests)
// ---------------------------------------------------------------------------

export function tokenise(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9+#-]/g, ""))
    .filter((t) => t.length > 0 && !STOPWORDS.has(t));
}


export function scoreTemplate(t: AgentTemplate, tokens: string[]): number {
  let rawTotal = 0;
  let matchedOriginal = 0;
  let hasPrimaryHit = false;

  // Score each original token: try the token itself first, then its synonyms
  for (const tok of tokens) {
    let hit = bestFieldHit(t, tok);
    if (hit === 0) {
      // Try synonyms for this token (at a discount -- 1 weight tier lower, min 1)
      const syns = SYNONYMS[tok];
      if (syns) {
        for (const syn of syns) {
          const synHit = bestFieldHit(t, syn);
          if (synHit > 0) {
            hit = Math.max(1, synHit - 1);
            break;
          }
        }
      }
    }
    if (hit > 0) {
      rawTotal += hit;
      matchedOriginal++;
      if (hit >= 3) hasPrimaryHit = true;
    }
  }

  if (matchedOriginal === 0 || !hasPrimaryHit) return 0;
  const coverage = matchedOriginal / tokens.length;
  return rawTotal * coverage;
}

function bestFieldHit(t: AgentTemplate, tok: string): number {
  // Weight 5: title, name, or id
  if (contains(t.title, tok) || contains(t.name, tok) || contains(t.id, tok)) return 5;

  // Weight 3: description, strengths, category, domain
  if (
    contains(t.description, tok) ||
    contains(t.strengths, tok) ||
    contains(t.category, tok) ||
    contains(t.domain, tok)
  ) {
    return 3;
  }

  // Weight 2: capabilities, skill slugs, skill friendly names
  if (t.capabilities) {
    for (const c of t.capabilities) if (contains(c, tok)) return 2;
  }
  const meta = t.skills?.meta;
  if (t.skills?.forceLoaded) {
    for (const slug of t.skills.forceLoaded) {
      if (contains(slug, tok)) return 2;
      if (meta?.[slug]?.name && contains(meta[slug].name!, tok)) return 2;
    }
  }
  if (t.skills?.hinted) {
    for (const slug of t.skills.hinted) {
      if (contains(slug, tok)) return 2;
      if (meta?.[slug]?.name && contains(meta[slug].name!, tok)) return 2;
    }
  }

  // Weight 1: skill descriptions, anti-patterns, channel
  if (meta) {
    for (const m of Object.values(meta)) {
      if (m.description && contains(m.description, tok)) return 1;
    }
  }
  if (t.antiPatterns) {
    for (const a of t.antiPatterns) if (contains(a, tok)) return 1;
  }
  if (contains(t.channel, tok)) return 1;

  return 0;
}

function contains(haystack: string | undefined, token: string): boolean {
  if (!haystack) return false;
  return haystack.toLowerCase().includes(token);
}
