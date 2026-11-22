/**
 * How a routing profile is named (`profiles.ts`): a lowercase slug, which is also how it is spelled in an endpoint
 * address (`/proxy/<surface>/p/<id>`), so it holds no dot, slash, percent sign or upper case that a path could read
 * another way. Light on purpose: the harness agent store and the endpoint's path reader import it.
 */

export const ROUTING_PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/u;

/** The longest name a person gives a profile. */
export const ROUTING_PROFILE_LABEL_MAX = 60;

export function isRoutingProfileId(value: unknown): value is string {
  return typeof value === "string" && ROUTING_PROFILE_ID.test(value);
}
