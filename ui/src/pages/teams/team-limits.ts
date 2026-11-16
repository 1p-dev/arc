/**
 * The build contract's limits on a team, which the runtime checks once at its
 * boundary (`TEAM_LIMITS` in `runtime/src/teams/types.ts`). The UI cannot
 * import runtime code, so this is a copy, held to the runtime's by
 * `team-limits.ui-parity.test.ts`. A field's `maxLength` stops typing past
 * the limit; the runtime's refusal stays the authority.
 */
export const TEAM_LIMITS = {
  name: 80,
  role: 40,
  title: 80,
  summary: 200,
  description: 4000,
  members: 50,
} as const;
