import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME } from "@/gateway/accountPools";

/** What the lines on a project's Account pools card go by: the form as it stands, not as it is saved. */
export type ProjectPoolForm = {
  /** The pools on this Arc, their names by id. */
  poolNames: ReadonlyMap<string, string>;
  /** The chosen default pool; null inherits. */
  defaultPoolId: string | null;
  /** The ticked pools, in the order they are saved. */
  allowedPools: readonly string[];
  /** The project's saved list can't be read. */
  listUnreadable: boolean;
  /** The form differs from what is saved. */
  dirty: boolean;
};

/** A changed form says what a save brings, never that it is so already. */
function whenItHolds(form: ProjectPoolForm, line: string): string {
  return form.dirty ? `After you save, ${line}` : line.charAt(0).toUpperCase() + line.slice(1);
}

/** That harness is paid by its own sign-in, never by a pool, but a chat's pool decides whether it may run there. */
const ANTIGRAVITY_CHATS =
  " Chats on Antigravity CLI use its own sign-in, but only run if their pool allows it.";

/** Under the default pool: whose chats use it. */
export function defaultPoolLine(form: ProjectPoolForm): string {
  const shown = form.defaultPoolId ?? form.allowedPools[0];
  if (shown !== undefined) {
    if (!form.poolNames.has(shown)) return "Nothing can run on this pool, because it isn't on this Arc.";
    return whenItHolds(
      form,
      `chats and tasks in this project use this pool, unless the chat or its agent has another pool that this project allows, or you picked one for the chat yourself.${ANTIGRAVITY_CHATS}`,
    );
  }
  return whenItHolds(
    form,
    `chats and tasks without their own pool use their agent's pool, or else ${DEFAULT_POOL_NAME}. Chats of an agent set up on a coding harness use that harness's pool in place of ${DEFAULT_POOL_NAME}, unless they run on Arc.${ANTIGRAVITY_CHATS}`,
  );
}

/** Under the tick boxes: which pools agents may use without asking. */
export function allowedPoolsLine(form: ProjectPoolForm): string {
  const { poolNames, defaultPoolId, allowedPools } = form;
  if (allowedPools.length > 0) {
    const here = allowedPools.flatMap((id) => poolNames.get(id) ?? []);
    if (here.length === 0) return "No ticked pool is on this Arc.";
    const line = `agents may use ${here.join(", ")} freely. Any other pool needs the operator's yes.`;
    return whenItHolds(form, line);
  }
  if (form.listUnreadable) return "Tick the pools agents here may use without asking.";
  const when = form.dirty ? "after you save, " : "";
  if (defaultPoolId === null || defaultPoolId === DEFAULT_POOL_ID) {
    return `No pools ticked: ${when}agents may use ${DEFAULT_POOL_NAME} without asking. Any other pool needs the operator's yes.`;
  }
  const name = poolNames.get(defaultPoolId);
  if (name === undefined) return `No pools ticked, and the default pool, ${defaultPoolId}, isn't on this Arc.`;
  return `No pools ticked: ${when}agents may use only ${name} without asking. Any other pool needs the operator's yes.`;
}

/** Below that: which pool the project's chats follow when the two settings don't show it by themselves, or null. */
export function followedPoolLine(form: ProjectPoolForm): string | null {
  const { poolNames, defaultPoolId, allowedPools } = form;
  const first = allowedPools[0];
  if (first === undefined) return null;
  if (defaultPoolId === null) {
    const name = poolNames.get(first);
    if (name === undefined) {
      return `No default pool is chosen, and the first ticked pool, ${first}, isn't on this Arc.`;
    }
    const so = form.dirty ? "No default pool is chosen, so after you save, chats" : "No default pool is set, so chats";
    return `${so} use ${name}, the first allowed pool. To use another, choose it as the Default pool.`;
  }
  const name = poolNames.get(defaultPoolId);
  return name !== undefined && !allowedPools.includes(defaultPoolId)
    ? `Tip: ${name} is chosen as the default pool but is not ticked under Allowed pools.`
    : null;
}
