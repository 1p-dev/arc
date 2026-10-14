import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";

/*
 * PlayerOneMark — the Player One mark as an element, for callers that want one. The
 * artwork itself lives in lib/player-one-mark.ts as a data URI, so this needs no
 * network and cannot fail while the gateway is unreachable, which is when the
 * reconnecting modal wants it most.
 *
 * Callers that need a URL string instead (an <img> fallback chain, say) should
 * import PLAYER_ONE_MARK_DATA_URI directly.
 */

export interface PlayerOneMarkProps {
  className?: string;
}

export function PlayerOneMark({ className = "" }: PlayerOneMarkProps) {
  return (
    <img
      src={PLAYER_ONE_MARK_DATA_URI}
      alt=""
      role="img"
      aria-label="Player One"
      className={className}
      draggable={false}
    />
  );
}

export default PlayerOneMark;
