// Shared agent-template defaults used by the forge UI surfaces.
//
// Both `CreateAgentModal` and the `AgentForge` page render the same gallery
// of bundled templates when the gateway hasn't returned a list yet (cold
// start, offline). They previously kept identical copies of this data
// inline, which drifted (e.g. the page had four extra category colours the
// modal lacked). Centralising here keeps the two surfaces in lock-step.
//
// `ForgePane` (right-panel preview) has a stricter local type with required
// `title`/`format` fields and is intentionally left alone.

export interface TemplateSummary {
  id: string;
  name: string;
  /**
   * Structural role label (e.g. "Coder"). For simple templates this mirrors
   * `name`; for packs it differs from the friendly `name`.
   */
  title?: string;
  domain: string;
  description: string;
  emoji: string;
  category: string;
  source: "bundled" | "user";
  /**
   * "simple" (single .md) or "pack" (directory). Absent = simple, for
   * back-compat with older server responses.
   */
  format?: "simple" | "pack";
  sourceUrl?: string;
  sourceProject?: string;
  credit?: string;
}

export const FALLBACK_TEMPLATES: TemplateSummary[] = [
  { id: "engineering-senior-developer", name: "Senior Developer", domain: "code", description: "Full-stack software engineer. Writes production-grade code, designs systems, reviews pull requests, and debugs complex issues.", emoji: "\u{1F4BB}", category: "engineering", source: "bundled" },
  { id: "engineering-frontend-developer", name: "Frontend Developer", domain: "code", description: "Frontend specialist. Builds responsive UIs with React, TypeScript, and modern CSS.", emoji: "\u{1F4BB}", category: "engineering", source: "bundled" },
  { id: "engineering-backend-architect", name: "Backend Architect", domain: "code", description: "Designs APIs, database schemas, service boundaries, and infrastructure.", emoji: "\u{1F4BB}", category: "engineering", source: "bundled" },
  { id: "engineering-ai-engineer", name: "AI Engineer", domain: "code", description: "Builds intelligent features, integrates LLM APIs, designs data pipelines.", emoji: "\u{1F4BB}", category: "engineering", source: "bundled" },
  { id: "engineering-devops-automator", name: "DevOps Automator", domain: "sysadmin", description: "Manages deployments, CI/CD pipelines, monitoring, containers, and cloud infrastructure.", emoji: "\u{1F4BB}", category: "engineering", source: "bundled" },
  { id: "design-ui-designer", name: "UI Designer", domain: "creative", description: "Creates component designs, layout systems, colour palettes, and visual hierarchies.", emoji: "\u{1F3A8}", category: "design", source: "bundled" },
  { id: "design-ux-researcher", name: "UX Researcher", domain: "research", description: "Analyses user behaviour, conducts usability testing, creates personas.", emoji: "\u{1F3A8}", category: "design", source: "bundled" },
  { id: "testing-api-tester", name: "API Tester", domain: "code", description: "API testing specialist. Validates endpoints, edge cases, and integration contracts.", emoji: "\u{1F9EA}", category: "testing", source: "bundled" },
  { id: "marketing-content-creator", name: "Content Creator", domain: "writing", description: "Creates blog posts, social media copy, email campaigns, and marketing materials.", emoji: "\u{1F4E3}", category: "marketing", source: "bundled" },
  { id: "product-sprint-prioritizer", name: "Sprint Prioritizer", domain: "general", description: "Prioritises backlogs, runs sprint planning, balances debt against features.", emoji: "\u{1F3AF}", category: "product", source: "bundled" },
  { id: "project-manager-senior", name: "Senior Project Manager", domain: "general", description: "Tracks progress, manages timelines, identifies risks, coordinates teams.", emoji: "\u{1F4CB}", category: "project-management", source: "bundled" },
  { id: "support-support-responder", name: "Support Responder", domain: "writing", description: "Handles customer support tickets with empathy, clarity, and efficiency.", emoji: "\u{1F6DF}", category: "support", source: "bundled" },
  { id: "data-analytics-reporter", name: "Data Analytics Reporter", domain: "research", description: "Analyses data, produces dashboards, and turns raw data into actionable insights.", emoji: "\u{2699}\u{FE0F}", category: "specialized", source: "bundled" },
  { id: "xr-interface-architect", name: "XR Interface Architect", domain: "code", description: "Designs spatial computing interfaces for VR/AR/MR platforms.", emoji: "\u{1F97D}", category: "spatial-computing", source: "bundled" },
];

export const CATEGORY_COLOURS: Record<string, string> = {
  engineering: "bg-blue-100 text-blue-700",
  design: "bg-purple-100 text-brand-icon",
  marketing: "bg-amber-100 text-[hsl(var(--status-warn))]",
  research: "bg-emerald-100 text-[hsl(var(--status-done))]",
  writing: "bg-rose-100 text-rose-700",
  product: "bg-teal-100 text-teal-700",
  "project-management": "bg-indigo-100 text-indigo-700",
  testing: "bg-orange-100 text-[hsl(var(--status-warn))]",
  support: "bg-cyan-100 text-cyan-700",
  specialized: "bg-stone-100 text-stone-700",
  "spatial-computing": "bg-violet-100 text-brand-icon",
  custom: "bg-stone-100 text-stone-700",
  general: "bg-stone-100 text-stone-700",
};

export function categoryColour(cat: string): string {
  return CATEGORY_COLOURS[cat] ?? CATEGORY_COLOURS.general;
}

export function categoryLabel(cat: string): string {
  return cat
    .split("-")
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}
