// ---------------------------------------------------------------------------
// Site Assist -- page definition schema
// ---------------------------------------------------------------------------
//
// A SiteAssistDefinition is the contract a page, tab, or modal publishes to
// the site-assist system: what the surface contains, how much of it the
// assistant covers, which `ui-*` skills to load, how the panel should look,
// and any predefined opening prompts.
//
// Definitions are declared inline in the component file that owns the surface
// (any number per file) via `defineAssist`, and registered while mounted via
// the hooks in SiteAssistContext. See private-repo/1p/plans/site-assist/PLAN.md.

import { z } from "zod";

const coverageSchema = z
  .object({
    /** How much of the surface the assistant can genuinely help with.
     *  `generic` is reserved for the built-in fallback definition. */
    level: z.enum(["full", "partial", "info", "generic"]),
    /** What is and is not covered, e.g. "model list and defaults are
     *  covered; provider auth is not". Shown to the agent verbatim. */
    notes: z.string().optional(),
  })
  .strict();

const panelConfigSchema = z
  .object({
    /** Panel header title. Defaults to "<definition title> assistant". */
    title: z.string().min(1).optional(),
    /** Presentation hint -- the UI's resolver makes the final call:
     *  push    = fixed right column, whole app (modals included) pushes left
     *  squeeze = wide-preview style; content area narrows, topbar stays full
     *  overlay = floats over the page without reflowing it
     *  auto    = no preference (default) */
    presentation: z.enum(["auto", "push", "squeeze", "overlay"]).optional(),
    width: z.enum(["sm", "md", "lg"]).optional(),
    placeholder: z.string().min(1).optional(),
    /** Welcome line shown above the composer when the thread is empty. */
    greeting: z.string().min(1).optional(),
    /** Auto-open the panel in a lightweight greeter state when this surface
     *  becomes active: an info card plus an input, no session created and no
     *  chat mounted until the operator engages. Closing it suppresses
     *  re-opening until they leave the surface and come back. */
    autoOpen: z.boolean().optional(),
    /** The greeter line, e.g. "Player One can help you with settings, just ask
     *  here". Shown only in the auto-opened greeter state. */
    intro: z.string().min(1).optional(),
  })
  .strict();

const assistPromptSchema = z
  .object({
    id: z.string().min(1),
    /** Button/link label, e.g. "Help me choose a model". */
    label: z.string().min(1),
    /** The message sent (or drafted) when the prompt fires. */
    prompt: z.string().min(1),
    /** send = fire immediately; draft = prefill the composer for editing.
     *  Defaults to send. */
    mode: z.enum(["send", "draft"]).optional(),
  })
  .strict();

export const siteAssistDefinitionSchema = z
  .object({
    /** Unique surface id, kebab-case, e.g. "settings-models". */
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "kebab-case id required"),
    /** Human title of the surface, e.g. "Models". */
    title: z.string().min(1),
    coverage: coverageSchema,
    /** One paragraph the agent always receives: what the surface shows and
     *  does. Keep it tight -- deep material belongs in the skill. */
    summary: z.string().min(1),
    /** Optional longer markdown for surfaces without a skill -- this is all
     *  the agent gets beyond the summary. */
    context: z.string().optional(),
    /**
     * Child skills the agent should load before answering: the `ui-*` page skills, and `arc-apps`, the Apps page's
     * skill, named as people see Arc apps (Frank, 26 Nov 2026).
     */
    skills: z.array(z.string().regex(/^(ui-[a-z0-9-]+|arc-apps)$/)).optional(),
    panel: panelConfigSchema.optional(),
    prompts: z.array(assistPromptSchema).optional(),
    /** Opt out: hide the floating assist button entirely on this surface
     *  (otherwise uncovered surfaces fall back to the generic assistant). */
    hidden: z.boolean().optional(),
  })
  .strict();

export type SiteAssistDefinition = z.infer<typeof siteAssistDefinitionSchema>;
export type SiteAssistCoverage = SiteAssistDefinition["coverage"];
export type SiteAssistPanelConfig = NonNullable<SiteAssistDefinition["panel"]>;
export type SiteAssistPrompt = NonNullable<SiteAssistDefinition["prompts"]>[number];
export type AssistPresentationHint = NonNullable<SiteAssistPanelConfig["presentation"]>;

/**
 * Declare a site-assist definition inline in a component file. Validates
 * strictly in dev (throws on a bad shape so the mistake is caught on first
 * render); production trusts the build and skips the parse.
 */
export function defineAssist(def: SiteAssistDefinition): SiteAssistDefinition {
  if (import.meta.env.DEV) {
    const result = siteAssistDefinitionSchema.safeParse(def);
    if (!result.success) {
      const issues = result.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new Error(`Invalid site-assist definition "${def?.id ?? "?"}": ${issues}`);
    }
  }
  return Object.freeze(def);
}

/**
 * Built-in fallback for surfaces that have not published a definition yet.
 * Sits at the bottom of the registration stack so the assist button still
 * works everywhere; coverage `generic` tells the agent it has no
 * page-specific knowledge beyond its tools.
 */
export const GENERIC_ASSIST_DEFINITION: SiteAssistDefinition = defineAssist({
  id: "generic",
  title: "Arc",
  coverage: {
    level: "generic",
    notes: "This page has no dedicated assist coverage yet.",
  },
  summary:
    "The operator is viewing a page of the Arc web UI that has no dedicated assistant coverage yet. " +
    "Help with general platform questions, point them at the right page or setting, and use your tools " +
    "to look up anything page-specific they ask about.",
  panel: {
    title: "Help",
    placeholder: "Ask about anything on this site…",
  },
});
