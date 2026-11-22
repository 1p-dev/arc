/**
 * The routing profile an endpoint address names (`/proxy/<surface>/p/<profile>/<route>`): Frank's ruling that a harness
 * is pointed at a named routing profile, chosen by the address (decision D-7d4cf19365fe), read here and held to the
 * caller's key.
 *
 * The name in the address never decides what a caller reaches. Only a harness session's key bound to that profile at
 * its session's start (`HarnessEndpointModels.profile`) may call an address naming it; the profile's models and option
 * at a limit come from that binding, and its accounts stay the harness's own list. An ordinary key, a key of another
 * profile, a profile that does not exist and a name that is no profile id are all refused, so nothing a caller writes in
 * the address opens anything. An address with no profile behaves exactly as it always did.
 *
 * The segment is read raw, before any decoding, against the profile id's own form (a lowercase slug): a dot, a slash, a
 * percent sign, a backslash or upper case is no profile and the path is unknown.
 */

import { isRoutingProfileId } from "../agents/routing/profile-id.js";
import { ROUTING_PROFILE_PATH_SEGMENT } from "./protocol-proxy-endpoints.js";

export type ProfilePath =
  /** The path with the profile's segment taken out, and the profile it named, if any. */
  | { pathname: string; profile?: string }
  /** A profile segment that is no profile id, or names no route after it: an unknown path. */
  | { unknown: true };

export function splitProfilePath(basePath: string, pathname: string): ProfilePath {
  const prefix = `${basePath}${ROUTING_PROFILE_PATH_SEGMENT}`;
  if (!pathname.startsWith(prefix)) {
    return { pathname };
  }
  const rest = pathname.slice(prefix.length);
  const slash = rest.indexOf("/");
  const segment = slash < 0 ? rest : rest.slice(0, slash);
  if (slash < 0 || !isRoutingProfileId(segment)) {
    return { unknown: true };
  }
  return { pathname: `${basePath}${rest.slice(slash)}`, profile: segment };
}

/**
 * Why a key may not call an address naming `profile`, in one sentence for the caller; undefined when it may. `bound` is
 * the profile the key's session was started on, none for a key that is no harness session's.
 */
export function profilePathRefusal(profile: string, bound: string | undefined): string | undefined {
  return bound === profile ? undefined : `This key is not bound to the routing profile "${profile}".`;
}
