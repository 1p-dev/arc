/**
 * Routes for the Agents section.
 *
 * These were exported alongside a two-tab strip that sat above both pages. The
 * strip is gone -- Agents reaches All agents through a link in its header, and
 * All agents links back the same way -- but the paths are referenced from both
 * pages and from the platform skills, so they keep one home.
 *
 * Adding another fixed `/agents/<segment>` page also means adding its segment
 * to RESERVED_AGENT_PATH_SEGMENTS in lib/sidebar-agent-scope.ts, which is what
 * stops the sidebar reading the segment as an agent id.
 */
export const AGENTS_ROUTE = "/agents";
export const ALL_AGENTS_INSTRUCTIONS_ROUTE = "/agents/all";
