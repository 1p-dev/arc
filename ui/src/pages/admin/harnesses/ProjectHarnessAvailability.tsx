import { useMemo } from "react";
import { useEligibleHarnesses } from "@/components/chat/model-picker/useEligibleHarnesses";
import type { CodersViewData } from "@/gateway/harnessManager";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS } from "./HarnessVisualParts";
import { asksAboutStart, coderRowStart, codersInProject, withLocalTimes, type CoderStarts } from "./coder-start-model";
import {
  allowsAnotherPool,
  coderRefusals,
  COMPUTER_SIGN_IN_HARNESS,
  computerSignInPlace,
  groupRefusedHarnesses,
  ownSignInCoders,
  poolStanding,
  refusalSparingOwnCoder,
  startFactsOf,
  type ComputerSignInState,
} from "./project-harness-model";

function harnessName(id: string): string {
  return id === "arc" ? "Arc" : acpHarnessDisplayName(id);
}

const PLACE_LABEL: Record<Exclude<ComputerSignInState, "online">, string> = {
  offline: "Offline",
  unavailable: "Unavailable",
  unknown: "Computer not known",
  "sign-in-unknown": "Sign-in not known",
  "depends-on-model": "Depends on the model",
  "depends-on-agent": "Depends on the agent",
  "pool-unread": "Pool can't be read",
};
/** What the page only doesn't know is quiet; amber is for what stops a start, or a pool that needs repair. */
const QUIET_STATES: readonly ComputerSignInState[] = [
  "unknown",
  "sign-in-unknown",
  "depends-on-model",
  "depends-on-agent",
];
/** The muted fill is almost this strip's own tone in light, so here the mark has a border. */
const QUIET_MARK_CLASS = cn(HARNESS_STATUS_MUTED_CLASS, "border border-muted-foreground/40");

/**
 * Which harnesses can start a new chat in the project picked on Coders, and why each other one can't, in the
 * runtime's own sentences (`routing.eligibleHarnesses`). Mount it with the project's id as its key, so one project's
 * answer is never shown under another's name.
 */
export function ProjectHarnessAvailability({
  projectId,
  data,
  coderStarts,
  poolName,
  allowedPools,
}: {
  projectId: string;
  data: CodersViewData;
  /** The runtime's answers about the coders on a computer's own sign-in (`useCoderStarts`). */
  coderStarts: CoderStarts;
  /** The project's pool as the strip's heading names it. */
  poolName: string | null;
  /** The pools the project allows; undefined when the page doesn't know them. */
  allowedPools: readonly string[] | undefined;
}) {
  const {
    data: sent,
    antigravityDetail,
    error,
  } = useEligibleHarnesses({
    enabled: true,
    projectId,
    requirePool: false,
    // The answer looks at the computers and the listed sign-ins, and nothing else tells the hook that one changed.
    refreshKey: startFactsOf(data.availableMachines, data.pools),
  });
  const answer = useMemo(() => sent && withLocalTimes(sent), [sent]);
  const coders = ownSignInCoders(codersInProject(data.coders, projectId), projectId, coderStarts);
  // A coder's answer can take long, and only Antigravity's line needs it: the other harnesses don't wait for it.
  const checkingCoders = coders.some(({ coder, start }) => !start && asksAboutStart(coder));
  const showLoader = useDelayedTrue((!answer || checkingCoders) && !error, LOADER_DELAY_MS);

  if (error) {
    return (
      <p role="alert" data-project-harnesses-error className="w-full text-[hsl(var(--tone-warning-fg))]">
        Couldn't check which harnesses can start here. {error}
      </p>
    );
  }
  if (!answer) {
    return showLoader ? (
      <p role="status" className="w-full text-muted-foreground">
        Checking which harnesses can start here...
      </p>
    ) : null;
  }

  const pool = data.pools.find((entry) => entry.id === answer.pool?.id);
  const place = computerSignInPlace({
    pool,
    hasPool: Boolean(answer.pool),
    coders,
    machines: data.availableMachines,
    pools: data.poolsSupported ? data.pools : null,
  });
  const rows = checkingCoders
    ? answer.harnesses.filter((row) => row.harness !== COMPUTER_SIGN_IN_HARNESS)
    : answer.harnesses;
  const eligible = rows.filter((row) => row.eligible);
  // The runtime's "can run" does not look at the computer, so an offline one wins over it.
  const heldByPlace = eligible.filter((row) => row.harness === COMPUTER_SIGN_IN_HARNESS && place.state !== "online");
  const available = eligible.filter((row) => !heldByPlace.includes(row));
  const spared = rows.flatMap((row) => {
    const state = row.eligible ? undefined : refusalSparingOwnCoder(row, coders);
    return state ? [{ row, state }] : [];
  });
  const refused = groupRefusedHarnesses(rows.filter((row) => !spared.some((kept) => kept.row === row)));
  // A coder's own refusal is said unless some start works, or the pool's refusal already says the same.
  const said = new Set(refused.map((group) => group.reason));
  const ownRefusals =
    checkingCoders || available.some((row) => row.harness === COMPUTER_SIGN_IN_HARNESS)
      ? []
      : coderRefusals(coders).filter(({ reason }) => !said.has(reason));
  // The row below of a coder that can't start says why too: then the chip alone is enough here.
  // Only coders linked to this project have a row below; an unlinked coder in the Default Project does not.
  const saidOnRow = (agentId: string, reason: string) =>
    Boolean(reason) &&
    coders.some(
      ({ coder }) =>
        coder.agentId === agentId &&
        asksAboutStart(coder) &&
        coder.projects.some((project) => project.id === projectId) &&
        coderRowStart(coder, projectId, coderStarts)?.reason === reason,
    );
  // What couldn't be checked, once for each different sentence.
  const unchecked = [...new Set(coders.flatMap(({ start }) => (start?.state === "unknown" ? [start.reason ?? ""] : [])))];
  const held: Array<{ harness: string; state: Exclude<ComputerSignInState, "online">; computers: string[] }> = [
    // The runtime's sentence says more than the word "Unavailable".
    ...heldByPlace.filter(() => place.state !== "unavailable" || ownRefusals.length === 0).map((row) => ({
      harness: row.harness,
      state: place.state as Exclude<ComputerSignInState, "online">,
      computers: place.computers,
    })),
    ...spared.map(({ row, state }) => ({ harness: row.harness, state, computers: [] })),
  ];
  // The answers are for the project's own pool, and an agent on another allowed pool can get different ones.
  const showPoolNote =
    data.poolsSupported &&
    Boolean(poolName) &&
    poolStanding(pool) !== "unread" &&
    allowsAnotherPool(allowedPools, pool?.id);
  const placeText = (place.onlySignIn ? antigravityDetail : undefined) ?? place.computers.join(", ");

  return (
    <ul
      data-project-harnesses={projectId}
      aria-busy={checkingCoders || undefined}
      className="w-full space-y-1 text-muted-foreground"
    >
      {available.length > 0 || !checkingCoders ? (
        <li data-project-harnesses-available>
          Can start a new chat:{" "}
          {available.length === 0
            ? "none"
            : available.map((row, index) => (
                <span key={row.harness} data-project-harness={row.harness}>
                  {index > 0 ? " · " : ""}
                  <span className="font-medium text-foreground">{harnessName(row.harness)}</span>
                  {row.harness === COMPUTER_SIGN_IN_HARNESS && placeText ? ` (${placeText})` : ""}
                </span>
              ))}
        </li>
      ) : null}
      {checkingCoders && showLoader ? (
        <li data-project-harness-checking={COMPUTER_SIGN_IN_HARNESS} className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">{harnessName(COMPUTER_SIGN_IN_HARNESS)}</span>
          <span className={cn(HARNESS_PILL_BASE, QUIET_MARK_CLASS)}>Checking</span>
        </li>
      ) : null}
      {available.map((row) =>
        row.warning ? (
          <li key={row.harness} data-project-harness-warning={row.harness}>
            <span className="font-medium text-foreground">{harnessName(row.harness)}</span>: {row.warning}
          </li>
        ) : null,
      )}
      {held.map((row) => (
        <li key={row.harness} data-project-harness-held={row.harness} className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">{harnessName(row.harness)}</span>
          <span
            className={cn(
              HARNESS_PILL_BASE,
              QUIET_STATES.includes(row.state) ? QUIET_MARK_CLASS : availabilityToneClasses("automatic"),
            )}
          >
            {PLACE_LABEL[row.state]}
          </span>
          {row.computers.length > 0 ? <span>{row.computers.join(", ")}</span> : null}
          {row.state === "sign-in-unknown" ? unchecked.map((reason) => <span key={reason}>{reason}</span>) : null}
        </li>
      ))}
      {refused.map((group) => (
        <li key={group.reason} data-project-harness-refused={group.harnesses.join(" ")}>
          <span className="font-medium text-foreground">{group.harnesses.map(harnessName).join(", ")}</span>
          {group.reason ? `: ${group.reason}` : ": Unavailable"}
        </li>
      ))}
      {ownRefusals.map(({ agentId, name, reason, refused }) => {
        const who = (
          <span className="font-medium text-foreground">
            {harnessName(COMPUTER_SIGN_IN_HARNESS)} ({name})
          </span>
        );
        return saidOnRow(agentId, reason) ? (
          <li key={agentId} data-project-coder-refused={agentId} className="flex flex-wrap items-center gap-1.5">
            {who}
            <span
              className={cn(
                HARNESS_PILL_BASE,
                refused ? availabilityToneClasses("automatic") : QUIET_MARK_CLASS,
              )}
            >
              {refused ? PLACE_LABEL.unavailable : PLACE_LABEL["depends-on-model"]}
            </span>
          </li>
        ) : (
          <li key={agentId} data-project-coder-refused={agentId}>
            {who}: {reason}
          </li>
        );
      })}
      {showPoolNote ? (
        <li data-project-harnesses-pool-note>
          These answers are for {poolName}. An agent with its own pool may get different ones.
        </li>
      ) : null}
    </ul>
  );
}
