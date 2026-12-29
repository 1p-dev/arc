import { useLayoutEffect, useMemo, type MutableRefObject } from "react";
import type { SessionTeam } from "@/hooks/useSessionTeam";
import { holdTeam } from "./list-hold";

/** The teams on screen, by the lower-cased key of the chat each belongs to; while a hand is on the list, those it has seen. */
export type ShownTeams = MutableRefObject<ReadonlyMap<string, SessionTeam>>;

const keyOf = (team: SessionTeam | null) => team?.current?.key.toLowerCase();

/**
 * A team with its helpers in the order on screen while `holding`. By the chat and not by the place it is read for: the
 * open lead's team becomes the root's as soon as one of its helpers is opened, and must not change its order then.
 */
export function useHeldTeam(live: SessionTeam | null, holding: boolean, shownTeams: ShownTeams): SessionTeam | null {
  return useMemo(() => {
    const shown = shownTeams.current.get(keyOf(live) ?? "");
    return holding && shown ? holdTeam(shown, live) : live;
  }, [holding, live, shownTeams]);
}

/** Notes what is on screen after each commit. */
export function useNoteShownTeams(shownTeams: ShownTeams, holding: boolean, teams: ReadonlyArray<SessionTeam | null>): void {
  useLayoutEffect(() => {
    const shown = new Map(holding ? shownTeams.current : []);
    for (const team of teams) {
      const key = keyOf(team);
      if (team && key) shown.set(key, team);
    }
    shownTeams.current = shown;
  });
}
