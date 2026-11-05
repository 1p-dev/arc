// Mount points for "Move to another Player One" (Backup tab) and "Pull from another
// Player One" (Restore tab). Their panels are lane 6's, under ./move/ (MovePanel.tsx
// and PullPanel.tsx); this file is where they plug in. The tabs draw each
// section's heading and one-line description and put the panel under them, so
// a panel draws only its body: the button, the code, its states.
//
// Wiring a panel is one line per mount below: replace the placeholder with the
// panel, keeping the props. Until then the mounts render nothing, so no button
// promises a move this runtime cannot make.

import type { Dispatch, ReactNode } from "react";
import type { ExportEstimateReady } from "@/gateway/backupApi";
import type { ReauthProof } from "@/gateway/backupContracts";
import type { ReauthAsk } from "./ReauthCheck";
import MovePanel from "./move/MovePanel";
import PullPanel from "./move/PullPanel";
import type { RestoreAction, RestoreState } from "./restore/restore-state";

/** Asks the operator to confirm it's them (`useReauthCheck`): resolves the proof, or null when they cancel. */
export type AskReauth = (ask: ReauthAsk) => Promise<ReauthProof | null>;

export interface MoveMountProps {
  /** "Include secrets" is ticked on the Backup tab. */
  includeSecrets: boolean;
  /**
   * The passphrase the operator set on the Backup tab: required with secrets,
   * optional without. Null when none is set or the one typed is not valid yet
   * (`passphraseProblem` says why); the panel then keeps its button disabled
   * with `passphraseProblem` as the reason.
   */
  passphrase: string | null;
  passphraseProblem: string | null;
  /** The backup's estimate, when known: size, part count, and whether it fits. */
  estimate: ExportEstimateReady | null;
  askReauth: AskReauth;
}

export interface PullMountProps {
  /** The Restore tab's state; `phase` says where the pull is. */
  state: RestoreState;
  /**
   * The Restore tab's reducer. The panel reports its half with `pull/checking`,
   * `pull/started` (the code is claimed: `awaitingConfirmation`), `pull/status`
   * and `pull/refused`; the import's phases after the parts arrive are the tab's.
   */
  dispatch: Dispatch<RestoreAction>;
  /** Checks a passphrase against the listing's `age` header (`backup.import.unlock`). */
  unlock: (passphrase: string) => Promise<void>;
  /**
   * Confirm on the awaitingConfirmation screen: `backup.pull.confirm`, then
   * `pull/confirmed`. Keep Confirm disabled while `state.server?.preview`
   * holds a blocker.
   */
  confirm: () => Promise<void>;
  /** Cancel: `backup.import.cancel`, then the tab starts over. */
  cancel: () => Promise<void>;
  askReauth: AskReauth;
}

export function MoveMount(props: MoveMountProps): ReactNode {
  return <MovePanel {...props} />;
}

export function PullMount(props: PullMountProps): ReactNode {
  return <PullPanel {...props} />;
}

/** True now lane 6's panels are wired above; while false, the tabs left out the empty sections. */
export const MOVE_PANELS_WIRED = true;
