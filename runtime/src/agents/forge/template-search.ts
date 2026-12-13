/**
 * Forge template search provider for context_search.
 *
 * Sources template data from `listTemplatesLite()` in template-registry.ts --
 * the avatar-free projection of the pre-built gallery index (plus a live
 * user-template scan). Scores queries by token containment across the lite
 * template: id, title, name, description, domain, category, strengths,
 * capabilities, skill slugs, skill names, and skill descriptions.
 *
 * Coverage-weighted: full-token matches rank highest, partial matches
 * still appear at reduced score. Strict by default: a template only
 * qualifies if at least one token hits a primary field
 * (title/name/id/description/domain). `relaxed` waives that gate (the
 * Forge matching flow uses it to cast a wider net).
 *
 * Also home of `renderTemplateSection()` -- the per-template markdown
 * section (description, strengths, capabilities, will-nots, skills) that
 * context_search's verbose mode returns for each hit. This used to be the
 * per-entry renderer of the retired build-time CATALOGUE.md.
 *
 * Moved out of `plugin/src/forge-templates.ts` by chunk 13, once chunk 08 had
 * moved `template-registry.ts`: runtime code reaches the registry directly
 * rather than through the `player-one-templates` seam. Plugin code reaches this
 * module through `player-one/plugin-sdk/player-one-forge-templates`.
 */

import { listTemplatesLite, type ForgeTemplateLite } from "../template-registry.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ForgeTemplateSearchResult = {
  template: ForgeTemplateLite;
  score: number;
};

export type ForgeTemplateSearchOptions = {
  /** Waive the primary-field gate so weaker (secondary-field / synonym-only)
   *  matches qualify. Used by the Forge matching flow to cast a wider net;
   *  regular context_search stays strict. */
  relaxed?: boolean;
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(["the", "a", "an", "for", "of", "to", "in", "with", "and", "or"]);

const DEFAULT_LIMIT = 8;

/** Common query synonyms. When a user searches "website", templates with
 *  "web", "landing-page", "frontend" should also match. Kept small and
 *  domain-specific -- this isn't a thesaurus, just bridging the most
 *  obvious gaps between operator language and pack vocabulary. */
export const SYNONYMS: Record<string, string[]> = Object.assign(Object.create(null) as Record<string, string[]>, {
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
});

/** Own-property lookup so Object.prototype keys like "constructor" never resolve to functions. */
function ownSynonyms(table: Record<string, string[]>, tok: string): string[] | undefined {
  return Object.hasOwn(table, tok) ? table[tok] : undefined;
}

function ownSkillMeta(
  meta: Record<string, { name?: string; description?: string; emoji?: string }> | undefined,
  slug: string,
): { name?: string; description?: string; emoji?: string } | undefined {
  return meta && Object.hasOwn(meta, slug) ? meta[slug] : undefined;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function searchForgeTemplates(
  query: string,
  limit = DEFAULT_LIMIT,
  options: ForgeTemplateSearchOptions = {},
): Promise<ForgeTemplateSearchResult[]> {
  let templates: ForgeTemplateLite[];
  try {
    templates = await listTemplatesLite();
  } catch (err) {
    console.warn(`[forge-templates] listTemplatesLite threw: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
  if (templates.length === 0) {
    console.warn("[forge-templates] listTemplatesLite returned 0 templates");
    return [];
  }

  const tokens = tokenise(query);
  if (tokens.length === 0) {
    return [];
  }

  // Corpus-frequency pass: common tokens get downweighted (idf), so the very
  // words that generate weak cross-pack brushes suppress themselves.
  const idf = buildIdf(templates, tokens);

  const scored: ForgeTemplateSearchResult[] = [];
  for (const t of templates) {
    const score = scoreTemplate(t, tokens, options.relaxed === true, idf);
    if (score > 0) {
      scored.push({ template: t, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.template.id.localeCompare(b.template.id);
  });

  const results = scored.slice(0, Math.max(1, limit));
  // The query is the agent's search brief, which carries words of the user's
  // message, so the line measures it and never prints it or its tokens.
  console.log(
    `[forge-templates] queryLen=${query.length} tokens=${tokens.length} templates=${templates.length} scored=${scored.length} returned=${results.length} top=${results[0]?.template.id ?? "none"}${options.relaxed ? " relaxed" : ""}`,
  );
  return results;
}

/** List every template (lite shape) grouped by category -- the "browse
 *  everything" fallback for when a Forge match comes back empty. */
export async function listForgeTemplatesByCategory(): Promise<Map<string, ForgeTemplateLite[]>> {
  const templates = await listTemplatesLite().catch(() => [] as ForgeTemplateLite[]);
  const byCategory = new Map<string, ForgeTemplateLite[]>();
  for (const t of templates) {
    const cat = t.category || "Other";
    const group = byCategory.get(cat) ?? [];
    group.push(t);
    byCategory.set(cat, group);
  }
  return byCategory;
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

/**
 * Score one template against the query tokens.
 *
 * `idf` (optional) is a per-token multiplier in (0,1] supplied by
 * `searchForgeTemplates`: inverse document frequency over the live corpus, so
 * tokens that appear in many templates ("booking", "research", "planning")
 * contribute proportionally less than rare, discriminating ones. The gate and
 * coverage stay on RAW hits -- idf shapes ranking, never eligibility. Omitted
 * (direct calls, tests): every token counts at full field weight, exactly the
 * pre-idf behaviour.
 */
export function scoreTemplate(
  t: ForgeTemplateLite,
  tokens: string[],
  relaxed = false,
  idf?: (tok: string) => number,
): number {
  let rawTotal = 0;
  let matchedOriginal = 0;
  let hasPrimaryHit = false;

  // Score each original token: try the token itself first, then its synonyms
  for (const tok of tokens) {
    let hit = bestFieldHit(t, tok);
    if (hit === 0) {
      // Try synonyms for this token (at a discount -- 1 weight tier lower, min 1)
      const syns = ownSynonyms(SYNONYMS, tok);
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
      // idf keyed on the ORIGINAL token even for synonym hits: a raw token
      // that missed everywhere has df=0 -> idf 1, so synonym matches keep
      // their (already tier-discounted) weight.
      rawTotal += hit * (idf ? idf(tok) : 1);
      matchedOriginal++;
      if (hit >= 3) {
        hasPrimaryHit = true;
      }
    }
  }

  if (matchedOriginal === 0) {
    return 0;
  }
  // Strict (default): require at least one primary-field hit so junk
  // secondary-only matches don't surface. Relaxed waives the gate -- any
  // hit qualifies (the Forge matching flow wants the wider net).
  if (!hasPrimaryHit && !relaxed) {
    return 0;
  }
  const coverage = matchedOriginal / tokens.length;
  // Strict also asks for half the request: "make a new haiku job" matched
  // four people templates on the word "job" alone (a third of the tokens),
  // and those rows sat beside real matches as if they were ones (2026-09-16).
  // A one- or two-word request is unaffected; relaxed keeps the wider net.
  if (!relaxed && tokens.length >= 3 && coverage < 0.5) {
    return 0;
  }
  return rawTotal * coverage;
}

/**
 * Build the normalised-idf function for a token set over the live corpus.
 * df(tok) = number of templates where the raw token hits ANY scored field
 * (substring-consistent with bestFieldHit). BM25-style idf, normalised so a
 * df=1 token keeps its full field weight (multiplier 1) and a token found in
 * every template tends toward 0. Computed inline per search -- the corpus is
 * ~80 lite entries, so the extra pass is microseconds and never goes stale
 * (no build artifact, user templates included automatically).
 */
export function buildIdf(templates: ForgeTemplateLite[], tokens: string[]): (tok: string) => number {
  const n = templates.length;
  if (n === 0) {
    return () => 1;
  }
  const df = new Map<string, number>();
  for (const tok of tokens) {
    let count = 0;
    for (const t of templates) {
      if (bestFieldHit(t, tok) > 0) {
        count++;
      }
    }
    df.set(tok, count);
  }
  const idfMax = Math.log(1 + (n - 0.5) / 1.5); // df=1 reference
  return (tok: string) => {
    const d = df.get(tok) ?? 0;
    if (d <= 1 || idfMax <= 0) {
      return 1;
    }
    const raw = Math.log(1 + (n - d + 0.5) / (d + 0.5));
    return Math.min(1, raw / idfMax);
  };
}

function bestFieldHit(t: ForgeTemplateLite, tok: string): number {
  // Weight 5: title, name, or id
  if (contains(t.title, tok) || contains(t.name, tok) || contains(t.id, tok)) {
    return 5;
  }

  // Weight 4: index-time search aliases (searchKeywords in template.yaml) --
  // operator-language synonyms written once at authoring/forge time
  // ("vacation", "airfare" on a travel pack). High weight on purpose: an
  // alias hit alone should qualify the template (it clears the primary gate).
  if (t.searchKeywords) {
    for (const k of t.searchKeywords) {
      if (contains(k, tok)) {
        return 4;
      }
    }
  }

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
    for (const c of t.capabilities) {
      if (contains(c, tok)) {
        return 2;
      }
    }
  }
  const meta = t.skills?.meta;
  if (t.skills?.forceLoaded) {
    for (const slug of t.skills.forceLoaded) {
      if (contains(slug, tok)) {
        return 2;
      }
      const entry = ownSkillMeta(meta, slug);
      if (entry?.name && contains(entry.name, tok)) {
        return 2;
      }
    }
  }
  if (t.skills?.hinted) {
    for (const slug of t.skills.hinted) {
      if (contains(slug, tok)) {
        return 2;
      }
      const entry = ownSkillMeta(meta, slug);
      if (entry?.name && contains(entry.name, tok)) {
        return 2;
      }
    }
  }

  // Weight 1: skill descriptions, anti-patterns, channel
  if (meta) {
    for (const m of Object.values(meta)) {
      if (m.description && contains(m.description, tok)) {
        return 1;
      }
    }
  }
  if (t.antiPatterns) {
    for (const a of t.antiPatterns) {
      if (contains(a, tok)) {
        return 1;
      }
    }
  }
  if (contains(t.channel, tok)) {
    return 1;
  }

  return 0;
}

/**
 * Word-start containment: the token must begin at a word boundary in the
 * haystack ("nda" matches "NDA review" and "NDAs" but NOT "standard",
 * "boundary" or "agenda"), and may extend past the word end ("design"
 * matches "designer"). Raw substring matching let short tokens leak --
 * "nda" alone hit 19 of 77 packs via standard/mandatory/agenda -- which
 * un-gated exactly the queries the keyword channel exists to compress.
 * Shared by BOTH routing scorers below (templates + live agents) so the
 * two surfaces gate identically.
 */
export function matchesToken(haystack: string | undefined, token: string): boolean {
  if (!haystack || !token) {
    return false;
  }
  const h = haystack.toLowerCase();
  let i = h.indexOf(token);
  while (i !== -1) {
    if (i === 0 || !isWordChar(h.charCodeAt(i - 1))) {
      return true;
    }
    i = h.indexOf(token, i + 1);
  }
  return false;
}

function isWordChar(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

const contains = matchesToken;

// ---------------------------------------------------------------------------
// Live-agent scorer -- the context_search `agents` provider's twin of
// scoreTemplate. Lives here (not in context-search.ts) so both routing
// scorers share one matcher + weight-tier scheme and stay testable without
// pulling in the runtime tool stack.
// ---------------------------------------------------------------------------

export function scoreAgent(p: AgentProfileLike, tokens: string[], synonyms: Record<string, string[]>): number {
  let rawTotal = 0;
  let matched = 0;
  let hasPrimaryHit = false;

  for (const tok of tokens) {
    let hit = agentFieldHit(p, tok);
    const syns = hit === 0 ? ownSynonyms(synonyms, tok) : undefined;
    if (syns) {
      for (const syn of syns) {
        const synHit = agentFieldHit(p, syn);
        if (synHit > 0) {
          hit = Math.max(1, synHit - 1);
          break;
        }
      }
    }
    if (hit > 0) {
      rawTotal += hit;
      matched++;
      if (hit >= 3) {
        hasPrimaryHit = true;
      }
    }
  }
  if (matched === 0 || !hasPrimaryHit) {
    return 0;
  }
  const coverage = matched / tokens.length;
  // Live agents get a 1.5x boost over forge templates so they rank first
  return rawTotal * coverage * 1.5;
}

/** The AgentProfile fields the scorer reads -- structural, so this module
 *  doesn't import the agent registry. */
export type AgentProfileLike = {
  agentId: string;
  name: string;
  domain: string;
  strengths: string;
  description?: string;
  capabilities?: string[];
  searchKeywords?: string[];
};

function agentFieldHit(p: AgentProfileLike, tok: string): number {
  // Word-start matching (shared with the template scorer) so short tokens
  // like "nda" don't leak into standard/boundary/agenda and un-gate noise.
  const c = (h: string | undefined) => contains(h, tok);
  if (c(p.name) || c(p.agentId)) {
    return 5;
  }
  // Index-time search aliases carried from the source pack's template.yaml
  // at forge time -- same tier + semantics as the template scorer (an alias
  // hit alone clears the primary gate, so a forged Travel Agent is findable
  // by "vacation" just like its template).
  if (p.searchKeywords) {
    for (const k of p.searchKeywords) {
      if (c(k)) {
        return 4;
      }
    }
  }
  if (c(p.description) || c(p.strengths) || c(p.domain)) {
    return 3;
  }
  if (p.capabilities) {
    for (const cap of p.capabilities) {
      if (c(cap)) {
        return 2;
      }
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Section renderer -- the full per-template markdown block returned by
// context_search's verbose mode (hoisted from the retired build-time
// CATALOGUE.md generator in build-gallery-index.mjs, typed against the
// lite shape).
// ---------------------------------------------------------------------------

export function renderTemplateSection(t: ForgeTemplateLite): string {
  const lines: string[] = [];
  const emoji = t.emoji ? `${t.emoji} ` : "";
  const name = t.name && t.name !== t.title ? `${t.name}, ` : "";
  lines.push(`### \`${t.id}\` -- ${emoji}${name}${t.title}`);
  lines.push("");
  const sourceTag = t.source === "user" ? "  |  **Source:** user template" : "";
  lines.push(
    `**Domain:** ${t.domain}${t.sandbox ? "  |  **Customer-facing:** yes" : ""}${t.channel ? `  |  **Channel:** ${t.channel}` : ""}${sourceTag}`,
  );
  lines.push("");
  if (t.description) {
    lines.push(oneLine(t.description));
    lines.push("");
  }
  if (t.strengths && t.strengths.trim() !== t.description?.trim()) {
    lines.push(`**Strengths:** ${oneLine(t.strengths)}`);
    lines.push("");
  }
  if (t.capabilities && t.capabilities.length > 0) {
    lines.push("**Capabilities:**");
    for (const c of t.capabilities) {
      lines.push(`- ${c.trim()}`);
    }
    lines.push("");
  }
  if (t.antiPatterns && t.antiPatterns.length > 0) {
    lines.push(`**Will not:** ${t.antiPatterns.map((a) => a.trim()).join("; ")}`);
    lines.push("");
  }
  if (t.searchKeywords && t.searchKeywords.length > 0) {
    lines.push(`**Search aliases:** ${t.searchKeywords.map((k) => k.trim()).join(", ")}`);
    lines.push("");
  }
  const force = t.skills?.forceLoaded ?? [];
  const hinted = t.skills?.hinted ?? [];
  if (force.length > 0 || hinted.length > 0) {
    lines.push("**Skills:**");
    if (force.length > 0) {
      const entries = force.map((slug) => renderSkillEntry(slug, ownSkillMeta(t.skills?.meta, slug)));
      lines.push(`- Core: ${entries.join("; ")}`);
    }
    if (hinted.length > 0) {
      const entries = hinted.map((slug) => renderSkillEntry(slug, ownSkillMeta(t.skills?.meta, slug)));
      lines.push(`- Available: ${entries.join("; ")}`);
    }
    lines.push("");
  }
  if (t.knowledgePaths && t.knowledgePaths.length > 0) {
    const names = t.knowledgePaths.map((p) => p.replace(/^KNOWLEDGE\//i, "")).join(", ");
    lines.push(`**Bundled knowledge:** ${names}`);
    lines.push("");
  }
  return lines.join("\n").trim();
}

function renderSkillEntry(slug: string, meta?: { name?: string; description?: string; emoji?: string }): string {
  if (!meta) {
    return `\`${slug}\``;
  }
  const name = meta.name ? ` (${meta.name}${meta.description ? `: ${oneLine(meta.description)}` : ""})` : "";
  return `\`${slug}\`${name}`;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}
