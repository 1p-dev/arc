import { type AccountPool, DEFAULT_POOL_ID, type PoolHarnessSignInRefView } from "@/gateway/accountPools";
import type { AvailableMachineOption, HarnessCoderOverviewRow } from "@/gateway/harnessManager";
import {
  OWN_SIGN_IN_CODE,
  refusedOverOwnSignIn,
  type EligibleHarnessWireRow,
} from "@/components/chat/model-picker/useEligibleHarnesses";
import { signInHomeOf } from "@/components/settings/machine-sign-in/sign-in-helpers";
import { GOOGLE_ANTIGRAVITY_PROVIDER } from "@/lib/machineSignIn";
import { coderStartKey, type CoderStart, type CoderStarts } from "./coder-start-model";

/** The harness that runs on a paired computer's own sign-in, so it needs that computer to be online. */
export const COMPUTER_SIGN_IN_HARNESS = "antigravity";

/**
 * `offline` and `unavailable` say a new chat can't start, so they are used only where a start would be refused. The
 * rest say what the page can't tell:
 * - `sign-in-unknown`: neither the page nor the runtime can say whether the sign-in works; a start would try it.
 * - `unknown`: which computer a new chat would use, or whether it is online.
 * - `depends-on-model`: the quota of the coder's own model is held, and another model may have some left.
 * - `depends-on-agent`: only some agents could start one, by a pool, a computer or a sign-in of their own.
 * - `pool-unread`: a pool a start would go by can't be read.
 */
export type ComputerSignInState =
  | "online"
  | "pool-unread"
  | "sign-in-unknown"
  | "unknown"
  | "depends-on-model"
  | "depends-on-agent"
  | "offline"
  | "unavailable";

/** One start that works settles it, and any doubt comes before saying that none can. */
const STATE_ORDER: readonly ComputerSignInState[] = [
  "online",
  "pool-unread",
  "sign-in-unknown",
  "unknown",
  "depends-on-model",
  "depends-on-agent",
  "offline",
  "unavailable",
];

/** The states that say no new chat can start. */
const REFUSED_STATES: readonly ComputerSignInState[] = ["offline", "unavailable"];

export type ComputerSignInPlace = {
  state: ComputerSignInState;
  /** The computers that state is about, by name. */
  computers: string[];
  /** The pool holds just this one sign-in, so its name can stand beside the computer's. */
  onlySignIn: boolean;
};

type Place = Pick<ComputerSignInPlace, "state" | "computers">;

function settle(places: readonly Place[]): Place {
  const state = STATE_ORDER.find((candidate) => places.some((place) => place.state === candidate));
  if (!state) return { state: "unknown", computers: [] };
  const computers = places.filter((place) => place.state === state).flatMap((place) => place.computers);
  return { state, computers: [...new Set(computers)] };
}

function signInsOf(pool: AccountPool | undefined): PoolHarnessSignInRefView[] {
  return (pool?.harnessSignIns ?? []).filter((entry) => entry.provider === GOOGLE_ANTIGRAVITY_PROVIDER);
}

/** The refusal `code` the runtime gave a sign-in when asked about a coder that uses it, by `signInKey`. */
type SignInRefusals = ReadonlyMap<string, string>;

function signInKey(nodeId: string, home: string | undefined): string {
  return `${nodeId}~${home ?? ""}`;
}

/**
 * One listed sign-in, as a start judges it: expired or turned off is refused. One with nothing stored about it is not,
 * nor one that needs verifying, but `pools.list` doesn't say whether that one is also turned off. Nor does it say that
 * one is at its limit, changed or taken out of the harness's list, so a coder's own answer about it wins.
 */
function signInPlace(
  entry: PoolHarnessSignInRefView,
  machines: readonly AvailableMachineOption[],
  refusals: SignInRefusals,
): Place {
  const machine = machines.find((candidate) => candidate.nodeId === entry.nodeId);
  const computers = machine ? [machine.name] : [];
  const refusal = refusals.get(signInKey(entry.nodeId, entry.home));
  if (refusal && refusal !== OWN_SIGN_IN_CODE.held) return { state: "unavailable", computers };
  const unsure = entry.status === "unavailable" || entry.status === "needs-verifying";
  if (!entry.available && !unsure) return { state: "unavailable", computers };
  if (!machine) return { state: "unknown", computers };
  if (!machine.online) return { state: "offline", computers };
  // Held for one coder's model: a start on another model may go through.
  if (refusal) return { state: "depends-on-agent", computers: [] };
  return { state: entry.available ? "online" : "sign-in-unknown", computers };
}

/** Whether a pool lets Antigravity in at all, before any of its sign-ins is looked at. */
export function poolStanding(pool: AccountPool | undefined): "allows" | "refuses" | "unread" {
  const policy = pool?.allowedHarnessesPolicy;
  if (!pool || !policy || policy.mode === "invalid" || pool.harnessSignInRefsError) return "unread";
  return policy.mode === "restricted" && !policy.harnesses.includes(COMPUTER_SIGN_IN_HARNESS) ? "refuses" : "allows";
}

/**
 * A list's sign-ins in its order. A start passes over one it can't use for a later one, but waits for one at its limit
 * or held for quota, so after such a one a later sign-in is no promise.
 */
function listedPlaces(
  entries: readonly PoolHarnessSignInRefView[],
  machines: readonly AvailableMachineOption[],
  refusals: SignInRefusals,
): Place[] {
  let waits = false;
  return entries.map((entry) => {
    const place = signInPlace(entry, machines, refusals);
    if (waits && place.state === "online") return { state: "depends-on-agent", computers: [] };
    const refusal = refusals.get(signInKey(entry.nodeId, entry.home));
    const online = machines.some((machine) => machine.nodeId === entry.nodeId && machine.online);
    waits ||= online && (refusal === OWN_SIGN_IN_CODE.resting || refusal === OWN_SIGN_IN_CODE.held);
    return place;
  });
}

/** The starts a pool's own list offers any agent on it. */
function poolPlaces(
  pool: AccountPool | undefined,
  machines: readonly AvailableMachineOption[],
  refusals: SignInRefusals,
): Place[] {
  const standing = poolStanding(pool);
  if (standing === "unread") return [{ state: "pool-unread", computers: [] }];
  if (standing === "refuses") return [{ state: "unavailable", computers: [] }];
  return listedPlaces(signInsOf(pool), machines, refusals);
}

/** One of the project's coders on its own sign-in, with the runtime's answer about a new chat with it. */
export type CoderStartHere = { coder: HarnessCoderOverviewRow; start: CoderStart | undefined };

export function ownSignInCoders(
  projectCoders: readonly HarnessCoderOverviewRow[],
  projectId: string,
  starts: CoderStarts,
): CoderStartHere[] {
  return projectCoders
    .filter((coder) => coder.harnessId === COMPUTER_SIGN_IN_HARNESS)
    .map((coder) => ({ coder, start: starts.get(coderStartKey(coder.agentId, projectId)) }));
}

/** The runtime doesn't always look at whether the computer is online, so an offline one wins over its answer. */
function coderPlace({ coder, start }: CoderStartHere): Place {
  const at = (state: ComputerSignInState): Place => ({ state, computers: coder.machine ? [coder.machine] : [] });
  if (!coder.machineOnline) return at("offline");
  if (start?.state === "starts") return at("online");
  if (start?.state === "depends-on-model") return at("depends-on-model");
  return at(start?.state === "refused" ? "unavailable" : "sign-in-unknown");
}

function signInRefusals(
  coders: readonly CoderStartHere[],
  machines: readonly AvailableMachineOption[],
): SignInRefusals {
  const refusals = new Map<string, string>();
  for (const { coder, start } of coders) {
    const nodeId = machines.find((machine) => machine.name === coder.machine)?.nodeId;
    if (!nodeId || !start?.code || !refusedOverOwnSignIn({ eligible: false, code: start.code })) continue;
    const home = coder.machineSignIn ? signInHomeOf(coder.machineSignIn) : undefined;
    refusals.set(signInKey(nodeId, home), start.code);
  }
  return refusals;
}

/** What a coder's own sign-in changes about "no new chat can start on the pool's"; undefined when it changes nothing. */
function sparedByCoders(coders: readonly CoderStartHere[]): "depends-on-agent" | "sign-in-unknown" | undefined {
  const states = coders.map((entry) => coderPlace(entry).state);
  if (states.includes("online") || states.includes("depends-on-model")) return "depends-on-agent";
  return states.includes("sign-in-unknown") ? "sign-in-unknown" : undefined;
}

/**
 * Where a new Antigravity chat in a project would run, and whether it can start there. A coder on its own sign-in is
 * the runtime's to answer for (`coders`), and the page adds only that its computer is offline. For any other agent,
 * `routing.eligibleHarnesses` answers for the project's pool and the page adds the computers' state; in a project
 * without a pool such an agent starts on the Default Pool's sign-ins, or on those of a pool of its own.
 */
export function computerSignInPlace(params: {
  pool: AccountPool | undefined;
  hasPool: boolean;
  coders: readonly CoderStartHere[];
  machines: readonly AvailableMachineOption[];
  /** Every pool, or null when they could not be read. */
  pools: readonly AccountPool[] | null;
}): ComputerSignInPlace {
  const { pool, hasPool, coders, machines, pools } = params;
  const refusals = signInRefusals(coders, machines);
  if (hasPool) {
    const signIns = signInsOf(pool);
    const listed = settle(listedPlaces(signIns, machines, refusals));
    const spared = REFUSED_STATES.includes(listed.state) ? sparedByCoders(coders) : undefined;
    return { ...(spared ? { state: spared, computers: [] } : listed), onlySignIn: signIns.length === 1 };
  }
  const defaultPool = pools?.find((entry) => entry.id === DEFAULT_POOL_ID);
  const elsewhere = (pools ?? [])
    .filter((entry) => entry !== defaultPool)
    .flatMap((entry) => poolPlaces(entry, machines, refusals))
    .filter((place) => !REFUSED_STATES.includes(place.state))
    .map((): Place => ({ state: "depends-on-agent", computers: [] }));
  const places = [...coders.map(coderPlace), ...poolPlaces(defaultPool, machines, refusals), ...elsewhere];
  return { ...settle(places), onlySignIn: false };
}

/**
 * What to show in place of a refusal for the project's pool, when one of the project's coders may still start on its
 * own sign-in: an answer for the project alone doesn't consider it. Undefined when the refusal stands.
 */
export function refusalSparingOwnCoder(
  row: EligibleHarnessWireRow,
  coders: readonly CoderStartHere[],
): "depends-on-agent" | "sign-in-unknown" | "pool-unread" | undefined {
  if (row.harness !== COMPUTER_SIGN_IN_HARNESS) return undefined;
  const spared = sparedByCoders(coders);
  return spared && row.code === "pool_sign_in_refs_unreadable" ? "pool-unread" : spared;
}

/** Why each of the project's coders on its own sign-in can't start one, or not on its own model. */
export function coderRefusals(
  coders: readonly CoderStartHere[],
): Array<{ agentId: string; name: string; reason: string; refused: boolean }> {
  return coders.flatMap(({ coder, start }) =>
    coder.machineOnline && (start?.state === "refused" || start?.state === "depends-on-model")
      ? [
          {
            agentId: coder.agentId,
            name: coder.name,
            reason: start.reason ?? "",
            refused: start.state === "refused",
          },
        ]
      : [],
  );
}

/** Changes when a computer comes or goes, or a listed sign-in's state does: the facts the runtime's answer looks at. */
export function startFactsOf(machines: readonly AvailableMachineOption[], pools: readonly AccountPool[]): string {
  return [
    ...machines.map((machine) => `${machine.name}:${machine.online}`),
    ...pools.flatMap((pool) =>
      (pool.harnessSignIns ?? []).map(
        (signIn) => `${pool.id}:${signIn.profileId}:${signIn.status}:${signIn.available}`,
      ),
    ),
  ].join("|");
}

/** Whether a project's saved list allows a pool besides its own; false when the page has no list to go by. */
export function allowsAnotherPool(allowedPools: readonly string[] | undefined, ownPoolId: string | undefined): boolean {
  const own = ownPoolId?.trim().toLowerCase();
  return (allowedPools ?? []).some((id) => Boolean(id.trim()) && id.trim().toLowerCase() !== own);
}

export type RefusedHarnessGroup = { reason: string; harnesses: string[] };

/** Refused rows under the sentence the runtime sent, each sentence said once, in the order they came. */
export function groupRefusedHarnesses(rows: readonly EligibleHarnessWireRow[]): RefusedHarnessGroup[] {
  const byReason = new Map<string, string[]>();
  for (const row of rows) {
    if (row.eligible) continue;
    const reason = row.reason?.trim() ?? "";
    byReason.set(reason, [...(byReason.get(reason) ?? []), row.harness]);
  }
  return [...byReason].map(([reason, harnesses]) => ({ reason, harnesses }));
}
