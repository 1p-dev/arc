/**
 * Opening a chat lands at its newest message, the bottom of the transcript, every time (private-repo/1p/plans/ui-shell/ B52):
 * from the sidebar, from a link and on a cold load.
 *
 * The thread reveals once its height has held still for a few frames, or after a short cap (useThreadReveal.ts),
 * and the follow then keeps the bottom as the content grows (Thread.tsx, the streaming follow). What left the view
 * behind, measured on 2026-10-12 on mai (the build before the shell rework) and the dev build alike, in two of seven
 * cold loads at 1440 by 900 and in half of them on a phone:
 *
 * - The reply-start hold (reply-start-hold.ts) is for a reply the person is watching arrive: a card that grows from
 *   its 96 px placeholder to its full height must not carry the reply's start off the top. A card already in the
 *   transcript draws the same way, from its placeholder, when its record and its chunk come in, and that is often
 *   after the reveal. The hold took that growth for a live one and kept the view where the reply starts, 350 to
 *   1,250 px above the end: "it's always half way through".
 * - A guard rather than a measured fault: the follow keeps the bottom only while the view is within the follow band
 *   of it, and while the chat lands nothing but the person's own scroll should take it out of that band.
 *
 * So the chat lands first: until the person touches the transcript (a press, the wheel, a touch, a key, either
 * scrollbar) or a run starts once the transcript is on screen, every growth is followed to the bottom and the hold
 * stands aside. A run that starts is new content the person is now watching, and the hold applies to it as before.
 * A run already going when the chat opens is part of the landing: its growth is followed until the person acts or
 * the next run starts.
 */
export type ThreadLanding = {
  /** Whether the chat is still landing: nothing new has started since it opened and the person has not acted. */
  readonly active: boolean;
  /** The person acted on the transcript: the landing is over. */
  end(): void;
  /**
   * The thread's run state and whether the transcript is on screen, each time either changes. A run that starts
   * while the transcript is on screen ends the landing; one already going, or starting while the chat still settles
   * out of sight, does not.
   */
  observeRun(running: boolean, revealed: boolean): void;
};

export function createThreadLanding(runningAtOpen = false): ThreadLanding {
  let active = true;
  let wasRunning = runningAtOpen;
  return {
    get active() {
      return active;
    },
    end() {
      active = false;
    },
    observeRun(running, revealed) {
      if (running && !wasRunning && revealed) active = false;
      wasRunning = running;
    },
  };
}
