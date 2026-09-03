/**
 * Example prompts for the homepage "try this" rotator.
 *
 * The web homepage shows a single box with a rotating example prompt. The
 * runtime decides which prompts to serve for a given agent; the UI just
 * rotates through whatever batch it gets back.
 *
 * Resolution order for any agent X (see {@link resolveExamplePrompts}):
 *   1. X's own `example-prompts.md`         -- the agent's bespoke set
 *   2. main's `default-example-prompts.md`  -- the platform default, seeded
 *                                              into main and editable there
 *   3. {@link BUILTIN_FALLBACK_PROMPTS}     -- so the box is never empty
 *
 * The markdown is a list of prompts separated by blank lines: one paragraph
 * per prompt. YAML frontmatter, HTML comments and markdown headings are
 * ignored, so a prompts file can carry human-facing notes at the top without
 * those leaking into the list. Agents customise prompts for their users by
 * writing their own `example-prompts.md`; absent that, everyone falls back to
 * the shared default.
 */

export type ExamplePromptSource = "agent" | "default" | "builtin";

/** Per-agent override file, read from the agent's workspace root. */
export const EXAMPLE_PROMPTS_FILENAME = "example-prompts.md";

/** Platform default, seeded into main's workspace and used as the fallback. */
export const DEFAULT_EXAMPLE_PROMPTS_FILENAME = "default-example-prompts.md";

/** How many prompts a single page load asks for by default. */
export const DEFAULT_EXAMPLE_PROMPT_LIMIT = 20;

/**
 * Never-empty safety net used only when neither the agent's file nor the
 * platform default resolves to anything (e.g. a fresh instance before the
 * default template has been seeded). Deliberately generic.
 */
export const BUILTIN_FALLBACK_PROMPTS: string[] = [
  "Summarise what's happened across my agents in the last 24 hours.",
  "Draft a friendly reply to the last message I received.",
  "What should I focus on today? Pull from my recent activity.",
  "Research a topic for me and come back with a short briefing.",
  "Turn this rough idea into a clear plan with next steps.",
];

/** Drop a leading YAML frontmatter block (`---` ... `---`). */
function stripFrontMatter(md: string): string {
  if (!md.startsWith("---")) {
    return md;
  }
  const end = md.indexOf("\n---", 3);
  if (end === -1) {
    return md;
  }
  return md.slice(end + "\n---".length).replace(/^\s+/, "");
}

/** Drop HTML comments so authors can leave notes inline. */
function stripHtmlComments(md: string): string {
  return md.replace(/<!--[\s\S]*?-->/g, "");
}

/**
 * Parse a prompts markdown file into a clean list of prompts. Each prompt is a
 * blank-line-separated paragraph; internal whitespace is collapsed to single
 * spaces so a wrapped paragraph reads as one line. Headings and empty
 * paragraphs are dropped.
 */
export function parseExamplePrompts(md: string): string[] {
  if (!md) {
    return [];
  }
  const body = stripHtmlComments(stripFrontMatter(md));
  return (
    body
      .split(/\n[ \t]*\n/)
      .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
      .filter((paragraph) => paragraph.length > 0)
      // Drop markdown headings / list-bullet artefacts -- a prompt is prose.
      .filter((paragraph) => !/^#{1,6}\s/.test(paragraph))
  );
}

/**
 * Shuffle (Fisher-Yates) and take up to `max`. `rng` is injectable so the
 * order is deterministic under test.
 */
export function pickExamplePrompts(
  prompts: string[],
  max: number = DEFAULT_EXAMPLE_PROMPT_LIMIT,
  rng: () => number = Math.random,
): string[] {
  const shuffled = [...prompts];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, Math.max(0, max));
}

/**
 * Resolve the prompt list for an agent, applying the agent -> default ->
 * builtin fallback. `readText` returns the file contents or `undefined` when
 * the file is absent/unreadable, keeping this pure and unit-testable.
 */
export function resolveExamplePrompts(opts: {
  readText: (filePath: string) => string | undefined;
  agentPromptsPath: string;
  defaultPromptsPath: string;
}): { prompts: string[]; source: ExamplePromptSource } {
  const agentPrompts = parseExamplePrompts(opts.readText(opts.agentPromptsPath) ?? "");
  if (agentPrompts.length > 0) {
    return { prompts: agentPrompts, source: "agent" };
  }

  const defaultPrompts = parseExamplePrompts(opts.readText(opts.defaultPromptsPath) ?? "");
  if (defaultPrompts.length > 0) {
    return { prompts: defaultPrompts, source: "default" };
  }

  return { prompts: [...BUILTIN_FALLBACK_PROMPTS], source: "builtin" };
}
