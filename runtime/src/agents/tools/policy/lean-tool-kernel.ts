/**
 * Every active agent's whole default tool surface (Frank, 2026-11-07): find,
 * load a tool, load a skill. A loaded tool joins the running turn, so the rest
 * cost one call when needed, and nano-tool-list names the basics to load.
 *
 * Its own module so the turn's tools filter (pi-embedded-runner) can fall back
 * to it without importing the prompt-config module and everything behind it.
 * The profiles' tool defaults (agent-profiles/layers.ts) are built from it.
 */
export const LEAN_TOOL_KERNEL: readonly string[] = Object.freeze(["context_search", "tools_load", "skills_load"]);
