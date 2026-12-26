import { useCallback, useRef, type MutableRefObject } from "react";

/** One send's place in the line. */
export interface StartTurn {
  /** This send starts the chat: it carries the person's picks and files the chat under its project. */
  readonly isFirst: boolean;
  /** Wait until the send that is starting the chat is over. If it did not start the chat, this one is first now. */
  afterStart: () => Promise<void>;
  /** This send can no longer be overtaken: the next one may go. */
  handOff: () => void;
  /** This send is over, sent or not. A first one that was not accepted leaves the start to a later send. */
  end: () => void;
}

const NO_LINE: StartTurn = { isFirst: false, afterStart: async () => {}, handOff: () => {}, end: () => {} };

/**
 * Lines up the sends of a chat that has not started, in the order they were made. Whether a send is the chat's first is
 * decided when its turn comes, not when it was made: when the one ahead fails before it is sent, the next one starts the
 * chat, with the person's picks and project. Every turn taken must be ended.
 */
export function useStartTurns(startedRef: MutableRefObject<boolean>): () => Promise<StartTurn> {
  const lastTurnRef = useRef<Promise<void> | null>(null);
  /** The send that is starting the chat, until it is over. */
  const startRef = useRef<Promise<void> | null>(null);
  return useCallback(async () => {
    const ahead = lastTurnRef.current;
    if (!ahead && startedRef.current) return NO_LINE;
    let handOff: () => void = () => {};
    const turn = new Promise<void>((resolve) => {
      handOff = resolve;
    });
    lastTurnRef.current = turn;
    void turn.then(() => {
      if (lastTurnRef.current === turn) lastTurnRef.current = null;
    });
    if (ahead) await ahead;
    let ownStart: Promise<void> | null = null;
    let endStart: () => void = () => {};
    const decide = () => {
      if (startedRef.current || startRef.current) return;
      ownStart = new Promise<void>((resolve) => {
        endStart = resolve;
      });
      startRef.current = ownStart;
    };
    decide();
    return {
      get isFirst() {
        return ownStart !== null;
      },
      afterStart: async () => {
        for (;;) {
          decide();
          if (ownStart || !startRef.current) return;
          await startRef.current;
        }
      },
      handOff,
      end: () => {
        if (ownStart && startRef.current === ownStart) startRef.current = null;
        endStart();
        handOff();
      },
    };
  }, [startedRef]);
}
